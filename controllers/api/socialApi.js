/**
 * controllers/api/socialApi.js
 * Player social features for the mobile app (tables: utils/socialSchema.js).
 *
 *   POST   /api/v1/games/:gameId/played        a launch: record it, tell followers
 *   GET    /api/v1/games/:gameId/recent-players last 20 players of a game
 *   GET    /api/v1/users/search?q=              find players by name, @username or email
 *   GET    /api/v1/users/:userId/profile        public profile + play history
 *   POST   /api/v1/users/:userId/follow         ask to follow (they must accept)
 *   DELETE /api/v1/users/:userId/follow         unfollow, or withdraw a request
 *   GET    /api/v1/users/:userId/followers      who follows them
 *   GET    /api/v1/users/:userId/following      who they follow
 *   GET    /api/v1/follow-requests              requests waiting for my answer
 *   POST   /api/v1/follow-requests/:userId/accept
 *   POST   /api/v1/follow-requests/:userId/decline
 *
 * A follow is a request until the followed player accepts it: only then does
 * it count, list, or bring "now playing" pushes (user_follows holds accepted
 * follows only; pending ones are in user_follow_requests).
 *
 * Pushes: "X is now playing Y" to a player's followers (recordPlay), "X wants
 * to follow you" to the player asked (follow) and "X accepted your follow
 * request" back to the one who asked (acceptFollowRequest).
 *
 * Public identity: a player's display_name once set, else their username —
 * the same rule as the leaderboard (gameXpApi.getLeaderboard).
 * Test Lab accounts (is_test_account) and deactivated users never appear, and
 * two players never see each other once one has blocked the other
 * (controllers/api/moderationApi.js).
 */
const db = require('../../config/database');
const fcm = require('../../utils/fcm');
const { formatImagePath } = require('../../utils/images');
const { NOT_BLOCKED } = require('../../utils/moderation');

const RECENT_PLAYERS_LIMIT = 20;
const PLAY_HISTORY_LIMIT   = 30;
const FOLLOW_LIST_LIMIT    = 200;
// A relaunch of the same game within this window doesn't notify followers
// again: a crash-and-reopen or a quick second session isn't news.
const NOTIFY_COOLDOWN_MINUTES = 30;
// Unfollow → follow again within this window doesn't send another "started
// following you" push to the same person (user_follow_notifications).
const FOLLOW_NOTIFY_COOLDOWN_HOURS = 24;

const PUBLIC_NAME = `COALESCE(NULLIF(TRIM(u.display_name), ''), u.username)`;
const VISIBLE_USER = `u.is_active = 1 AND u.is_test_account = 0`;
// The games a player can actually open from the catalogue (getAllGames).
const CATALOG_GAME = `g.is_active = 1 AND g.release_stage = 'live' AND g.is_sandbox = 0`;

const toId = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) && n > 0 && String(n) === String(v).trim() ? n : null;
};

const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);

async function countFollows(userId) {
  const [[row]] = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM user_follows f JOIN users u ON u.id = f.follower_id
         WHERE f.following_id = ? AND ${VISIBLE_USER}) AS followers,
       (SELECT COUNT(*) FROM user_follows f JOIN users u ON u.id = f.following_id
         WHERE f.follower_id = ? AND ${VISIBLE_USER}) AS following`,
    [userId, userId]
  );
  return { followersCount: Number(row.followers), followingCount: Number(row.following) };
}
exports.countFollows = countFollows;

// Requests waiting for this player's answer, from players who can be seen.
async function countFollowRequests(userId) {
  const [[row]] = await db.query(
    `SELECT COUNT(*) AS n FROM user_follow_requests r JOIN users u ON u.id = r.requester_id
     WHERE r.target_id = ? AND ${VISIBLE_USER}`,
    [userId]
  );
  return Number(row.n);
}
exports.countFollowRequests = countFollowRequests;

// The viewer's relation to the player in u.id, as a column: 'following' (an
// accepted follow), 'requested' (waiting for them) or 'none'. Takes the
// viewer's id twice.
const FOLLOW_STATUS = `CASE
    WHEN EXISTS(SELECT 1 FROM user_follows mf
                WHERE mf.follower_id = ? AND mf.following_id = u.id) THEN 'following'
    WHEN EXISTS(SELECT 1 FROM user_follow_requests mr
                WHERE mr.requester_id = ? AND mr.target_id = u.id) THEN 'requested'
    ELSE 'none' END`;

async function findVisibleUser(userId, viewerId) {
  const [rows] = await db.query(
    `SELECT u.id, ${PUBLIC_NAME} AS name, u.avatar, u.level, u.created_at, u.username, u.bio
     FROM users u
     WHERE u.id = ? AND (u.id = ? OR (${VISIBLE_USER} AND ${NOT_BLOCKED}))`,
    [userId, viewerId, viewerId, viewerId]
  );
  return rows[0] || null;
}

// ─── Plays ──────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/games/:gameId/played
 * The app calls this once a game session has actually started. The player is
 * whoever the JWT says — unlike /api/analytics/game-play, which takes a user_id
 * from the body and so can't be trusted to send pushes in someone's name.
 */
exports.recordPlay = async (req, res) => {
  const userId = req.user.id;
  const gameId = toId(req.params.gameId);
  if (!gameId) return res.status(400).json({ error: 'Invalid game id' });

  try {
    const [[game]] = await db.query(
      `SELECT g.id, g.title, g.secondary_thumbnail, g.thumbnail_url
       FROM games g WHERE g.id = ? AND ${CATALOG_GAME}`,
      [gameId]
    );
    // Demos, Test Lab builds and unlisted games aren't something a friend can
    // join from the catalogue: accept the call, record nothing.
    if (!game) return res.json({ recorded: false });

    const [[player]] = await db.query(
      `SELECT u.id, ${PUBLIC_NAME} AS name, u.is_test_account FROM users u WHERE u.id = ? AND u.is_active = 1`,
      [userId]
    );
    if (!player || player.is_test_account) return res.json({ recorded: false });

    // Read the previous launch before overwriting it, to apply the cooldown.
    const [[prev]] = await db.query(
      `SELECT TIMESTAMPDIFF(MINUTE, last_played_at, NOW()) AS minutesAgo
       FROM user_game_activity WHERE user_id = ? AND game_id = ?`,
      [userId, gameId]
    );
    await db.query(
      `INSERT INTO user_game_activity (user_id, game_id, first_played_at, last_played_at, play_count)
       VALUES (?, ?, NOW(), NOW(), 1)
       ON DUPLICATE KEY UPDATE last_played_at = NOW(), play_count = play_count + 1`,
      [userId, gameId]
    );

    const shouldNotify = !prev || prev.minutesAgo === null || prev.minutesAgo >= NOTIFY_COOLDOWN_MINUTES;
    // Respond first: a slow FCM round trip must never hold up a game launch.
    res.json({ recorded: true, notified: shouldNotify });
    if (shouldNotify) {
      notifyFollowers(player, game).catch((err) =>
        console.error('notifyFollowers error:', err.message));
    }
  } catch (err) {
    console.error('recordPlay error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Could not record play' });
  }
};

async function notifyFollowers(player, game) {
  const [rows] = await db.query(
    `SELECT f.follower_id FROM user_follows f
     JOIN users u ON u.id = f.follower_id
     WHERE f.following_id = ? AND ${VISIBLE_USER} AND u.notify_following_playing = 1`,
    [player.id]
  );
  if (!rows.length) return 0;

  return fcm.sendToUsers(rows.map((r) => r.follower_id), exports.buildPlayingNotification(player, game));
}

// Kept separate so the exact wording and payload are unit-testable.
exports.buildPlayingNotification = (player, game) => ({
  title: `🎮 ${player.name} is playing ${game.title}`,
  body: `Hey, ${player.name} is now playing ${game.title}. Click to join the game!`,
  // Same art as the "new game is live" push: the wide banner, else the cover.
  // Raw stored path: fcm.js resolves legacy /images/... paths to absolute URLs.
  imageUrl: game.secondary_thumbnail || game.thumbnail_url || null,
  data: { type: 'friend_playing', game_id: game.id, user_id: player.id },
});

/**
 * GET /api/v1/games/:gameId/recent-players
 * The most recent players of a game, newest first, one row per player.
 */
exports.getRecentPlayers = async (req, res) => {
  const gameId = toId(req.params.gameId);
  if (!gameId) return res.status(400).json({ error: 'Invalid game id' });

  try {
    const [rows] = await db.query(
      `SELECT a.user_id, ${PUBLIC_NAME} AS name, u.avatar, a.last_played_at
       FROM user_game_activity a
       JOIN users u ON u.id = a.user_id
       WHERE a.game_id = ? AND ${VISIBLE_USER} AND ${NOT_BLOCKED}
       ORDER BY a.last_played_at DESC, a.user_id DESC
       LIMIT ?`,
      [gameId, req.user.id, req.user.id, RECENT_PLAYERS_LIMIT]
    );
    res.json({
      players: rows.map((r) => ({
        userId: r.user_id,
        name: r.name,
        avatar: r.avatar || null,
        lastPlayedAt: iso(r.last_played_at),
      })),
    });
  } catch (err) {
    console.error('getRecentPlayers error:', err);
    res.status(500).json({ error: 'Could not load recent players' });
  }
};

// ─── Profiles ───────────────────────────────────────────────────────────────

/**
 * GET /api/v1/users/:userId/profile
 * What any player may see about another: name, @username, description, photo,
 * level, follow counts, where the caller stands with them, and what they've
 * been playing. Email is never part of it.
 */
exports.getPublicProfile = async (req, res) => {
  const viewerId = req.user.id;
  const userId = toId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user id' });

  try {
    const user = await findVisibleUser(userId, viewerId);
    if (!user) return res.status(404).json({ error: 'Player not found' });

    const [counts, [[rel]], [history]] = await Promise.all([
      countFollows(userId),
      db.query(
        `SELECT
           EXISTS(SELECT 1 FROM user_follows WHERE follower_id = ? AND following_id = ?) AS following,
           EXISTS(SELECT 1 FROM user_follow_requests WHERE requester_id = ? AND target_id = ?) AS requested,
           EXISTS(SELECT 1 FROM user_follow_requests WHERE requester_id = ? AND target_id = ?) AS requested_you`,
        [viewerId, userId, viewerId, userId, userId, viewerId]
      ),
      db.query(
        `SELECT g.id, g.title, g.thumbnail_url, g.genre, a.last_played_at, a.play_count
         FROM user_game_activity a
         JOIN games g ON g.id = a.game_id
         WHERE a.user_id = ? AND ${CATALOG_GAME}
         ORDER BY a.last_played_at DESC
         LIMIT ?`,
        [userId, PLAY_HISTORY_LIMIT]
      ),
    ]);
    const followStatus = rel.following ? 'following' : rel.requested ? 'requested' : 'none';

    res.json({
      id: user.id,
      name: user.name,
      username: user.username || null,
      bio: user.bio || null,
      avatar: user.avatar || null,
      level: user.level ?? 1,
      memberSince: iso(user.created_at),
      isMe: user.id === viewerId,
      followStatus,
      isFollowing: followStatus === 'following',
      // They asked to follow the viewer: the app offers Accept / Decline here.
      requestedYou: !!rel.requested_you,
      ...counts,
      playHistory: history.map((h) => ({
        // String, like every id in /all-games, so the app's findGame() matches.
        gameId: String(h.id),
        title: h.title,
        genre: h.genre || null,
        thumbnail: formatImagePath(h.thumbnail_url) || null,
        lastPlayedAt: iso(h.last_played_at),
        playCount: h.play_count,
      })),
    });
  } catch (err) {
    console.error('getPublicProfile error:', err);
    res.status(500).json({ error: 'Could not load profile' });
  }
};

// ─── Search ─────────────────────────────────────────────────────────────────

const SEARCH_LIMIT = 20;
const SEARCH_MIN_LENGTH = 2;
const SEARCH_MAX_LENGTH = 64;
// Per player: the app searches as you type (debounced), so this is generous
// for a person and a wall for a script walking through emails.
const SEARCH_WINDOW_MS = 60 * 1000;
const SEARCH_MAX_PER_WINDOW = 60;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const searchWindows = new Map(); // userId → { start, count }

function searchAllowed(userId, now = Date.now()) {
  if (searchWindows.size > 5000) {
    for (const [id, w] of searchWindows) if (now - w.start >= SEARCH_WINDOW_MS) searchWindows.delete(id);
  }
  const w = searchWindows.get(userId);
  if (!w || now - w.start >= SEARCH_WINDOW_MS) {
    searchWindows.set(userId, { start: now, count: 1 });
    return true;
  }
  w.count += 1;
  return w.count <= SEARCH_MAX_PER_WINDOW;
}
exports._resetSearchLimit = () => searchWindows.clear();

// LIKE treats % and _ as wildcards and \ as its escape: match them literally.
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * GET /api/v1/users/search?q=
 * Players whose display name or username contains q (a leading @ is ignored),
 * best matches first. A q shaped like an email address instead finds the one
 * player who verified exactly that address: a part of an address finds no
 * one, and no address is ever sent back, so search can't be used to collect
 * emails. Test Lab and deactivated accounts never appear.
 */
exports.searchPlayers = async (req, res) => {
  const viewerId = req.user.id;
  const raw = String(req.query.q ?? '').trim().slice(0, SEARCH_MAX_LENGTH);
  const isEmail = EMAIL_SHAPE.test(raw);
  const term = isEmail ? raw.toLowerCase() : raw.replace(/^@+/, '').trim();
  if (term.length < SEARCH_MIN_LENGTH) return res.json({ users: [] });
  if (!searchAllowed(viewerId)) {
    return res.status(429).json({ error: 'Too many searches, please wait a moment.' });
  }

  let where, whereParams, order, orderParams;
  if (isEmail) {
    where = 'u.email = ? AND u.email_verified = 1';
    whereParams = [term];
    order = 'u.id';
    orderParams = [];
  } else {
    const contains = `%${escapeLike(term)}%`;
    const prefix = `${escapeLike(term)}%`;
    where = '(u.display_name LIKE ? OR u.username LIKE ?)';
    whereParams = [contains, contains];
    // Exact name, then names starting with it, then the rest; busier
    // (higher level) players first within each.
    order = `CASE WHEN u.username = ? OR u.display_name = ? THEN 0
                  WHEN u.username LIKE ? OR u.display_name LIKE ? THEN 1
                  ELSE 2 END, u.level DESC, u.id DESC`;
    orderParams = [term, term, prefix, prefix];
  }

  try {
    const [rows] = await db.query(
      `SELECT u.id, ${PUBLIC_NAME} AS name, u.username, u.avatar, u.level,
              ${FOLLOW_STATUS} AS follow_status
       FROM users u
       WHERE ${where} AND ${VISIBLE_USER} AND ${NOT_BLOCKED}
       ORDER BY ${order}
       LIMIT ?`,
      [viewerId, viewerId, ...whereParams, viewerId, viewerId, ...orderParams, SEARCH_LIMIT]
    );
    res.json({
      users: rows.map((r) => ({
        userId: r.id,
        name: r.name,
        username: r.username || null,
        avatar: r.avatar || null,
        level: r.level ?? 1,
        followStatus: r.follow_status,
        isFollowing: r.follow_status === 'following',
        isMe: r.id === viewerId,
      })),
    });
  } catch (err) {
    console.error('searchPlayers error:', err);
    res.status(500).json({ error: 'Could not search players' });
  }
};

// ─── Follows ────────────────────────────────────────────────────────────────

// Counts for both sides, so the app can update the profile being viewed and
// the caller's own "following" number without another round trip.
async function followResponse(userId, viewerId, followStatus) {
  const [theirs, mine] = await Promise.all([countFollows(userId), countFollows(viewerId)]);
  return {
    followStatus,
    isFollowing: followStatus === 'following',
    followersCount: theirs.followersCount,
    myFollowingCount: mine.followingCount,
  };
}

/**
 * POST /api/v1/users/:userId/follow
 * Asks to follow: nothing changes for anyone's counts until they accept.
 * Already following → no-op. Asking again while a request waits is silent.
 */
exports.follow = async (req, res) => {
  const followerId = req.user.id;
  const userId = toId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user id' });
  if (userId === followerId) return res.status(400).json({ error: 'You can’t follow yourself' });

  try {
    const user = await findVisibleUser(userId, followerId);
    if (!user) return res.status(404).json({ error: 'Player not found' });

    const [[already]] = await db.query(
      'SELECT 1 AS hit FROM user_follows WHERE follower_id = ? AND following_id = ?',
      [followerId, userId]
    );
    if (already) return res.json(await followResponse(userId, followerId, 'following'));

    const [ins] = await db.query(
      'INSERT IGNORE INTO user_follow_requests (requester_id, target_id) VALUES (?, ?)',
      [followerId, userId]
    );
    // Only a new request is announced, after the response like every push.
    if (ins.affectedRows === 1) {
      res.on('finish', () => {
        notifyFollowRequest(followerId, userId).catch((err) =>
          console.error('notifyFollowRequest error:', err.message));
      });
    }
    res.json(await followResponse(userId, followerId, 'requested'));
  } catch (err) {
    console.error('follow error:', err);
    res.status(500).json({ error: 'Could not update follow' });
  }
};

/**
 * DELETE /api/v1/users/:userId/follow
 * Unfollow, or take back a request they haven't answered: either way the
 * caller ends up not following.
 */
exports.unfollow = async (req, res) => {
  const followerId = req.user.id;
  const userId = toId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user id' });
  if (userId === followerId) return res.status(400).json({ error: 'You can’t follow yourself' });

  try {
    await db.query(
      'DELETE FROM user_follows WHERE follower_id = ? AND following_id = ?',
      [followerId, userId]
    );
    await db.query(
      'DELETE FROM user_follow_requests WHERE requester_id = ? AND target_id = ?',
      [followerId, userId]
    );
    res.json(await followResponse(userId, followerId, 'none'));
  } catch (err) {
    console.error('unfollow error:', err);
    res.status(500).json({ error: 'Could not update follow' });
  }
};

// Push "<name> wants to follow you" to the player asked, with the asker's
// photo as the image. Skipped for Test Lab / deactivated askers, when the
// player turned these pushes off, and when the same pair was already
// announced within FOLLOW_NOTIFY_COOLDOWN_HOURS (request, withdraw, request
// again can't spam). Returns whether a push was attempted.
async function notifyFollowRequest(requesterId, targetId) {
  const [[requester]] = await db.query(
    `SELECT u.id, ${PUBLIC_NAME} AS name, u.avatar FROM users u
     WHERE u.id = ? AND ${VISIBLE_USER}`,
    [requesterId]
  );
  if (!requester) return false;

  // Not stamped when off, so turning them back on doesn't mute a request
  // that came meanwhile for the cooldown.
  const [[target]] = await db.query('SELECT notify_new_follower FROM users WHERE id = ?', [targetId]);
  if (!target || target.notify_new_follower === 0) return false;

  // Read, then stamp. (A single conditional upsert can't tell "left alone"
  // from "inserted": mysql2 connects with FOUND_ROWS, so both report
  // affectedRows 1.) The app sends one follow per player at a time, so the
  // gap between the two queries isn't a practical race.
  const [[recent]] = await db.query(
    `SELECT 1 AS hit FROM user_follow_notifications
     WHERE follower_id = ? AND following_id = ? AND notified_at > NOW() - INTERVAL ? HOUR`,
    [requesterId, targetId, FOLLOW_NOTIFY_COOLDOWN_HOURS]
  );
  if (recent) return false;
  await db.query(
    `INSERT INTO user_follow_notifications (follower_id, following_id, notified_at)
     VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE notified_at = NOW()`,
    [requesterId, targetId]
  );

  await fcm.sendToUsers([targetId], exports.buildFollowRequestNotification(requester));
  return true;
}
exports.notifyFollowRequest = notifyFollowRequest;

// Push "<name> accepted your follow request" to the player who asked. Same
// switch as the request push (it is about followers either way).
async function notifyFollowAccepted(accepterId, requesterId) {
  const [[accepter]] = await db.query(
    `SELECT u.id, ${PUBLIC_NAME} AS name, u.avatar FROM users u
     WHERE u.id = ? AND ${VISIBLE_USER}`,
    [accepterId]
  );
  if (!accepter) return false;
  const [[requester]] = await db.query('SELECT notify_new_follower FROM users WHERE id = ?', [requesterId]);
  if (!requester || requester.notify_new_follower === 0) return false;
  await fcm.sendToUsers([requesterId], exports.buildFollowAcceptedNotification(accepter));
  return true;
}
exports.notifyFollowAccepted = notifyFollowAccepted;

exports.buildFollowRequestNotification = (requester) => ({
  title: '👋 Follow request',
  body: `${requester.name} wants to follow you. Tap to accept or decline.`,
  // The asker's photo (R2 upload or Play Games portrait); none → text only.
  imageUrl: requester.avatar || null,
  data: { type: 'follow_request', user_id: requester.id },
});

exports.buildFollowAcceptedNotification = (accepter) => ({
  title: '🤝 Follow request accepted',
  body: `${accepter.name} accepted your follow request. You'll see when they're playing.`,
  imageUrl: accepter.avatar || null,
  data: { type: 'follow_accepted', user_id: accepter.id },
});

// ─── Follow requests ────────────────────────────────────────────────────────

/**
 * GET /api/v1/follow-requests
 * Players waiting for the caller to accept them, newest first.
 */
exports.getFollowRequests = async (req, res) => {
  const viewerId = req.user.id;
  try {
    const [rows] = await db.query(
      `SELECT u.id, ${PUBLIC_NAME} AS name, u.username, u.avatar, u.level, r.created_at
       FROM user_follow_requests r
       JOIN users u ON u.id = r.requester_id
       WHERE r.target_id = ? AND ${VISIBLE_USER}
       ORDER BY r.created_at DESC, u.id DESC
       LIMIT ?`,
      [viewerId, FOLLOW_LIST_LIMIT]
    );
    res.json({
      count: rows.length < FOLLOW_LIST_LIMIT ? rows.length : await countFollowRequests(viewerId),
      requests: rows.map((r) => ({
        userId: r.id,
        name: r.name,
        username: r.username || null,
        avatar: r.avatar || null,
        level: r.level ?? 1,
        requestedAt: iso(r.created_at),
      })),
    });
  } catch (err) {
    console.error('getFollowRequests error:', err);
    res.status(500).json({ error: 'Could not load follow requests' });
  }
};

/**
 * POST /api/v1/follow-requests/:userId/accept
 * The request becomes a follow, in one transaction so it can't be both or
 * neither. 404 when there is no such request (answered on another device,
 * or withdrawn).
 */
exports.acceptFollowRequest = async (req, res) => {
  const viewerId = req.user.id;
  const requesterId = toId(req.params.userId);
  if (!requesterId) return res.status(400).json({ error: 'Invalid user id' });

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();
    const [del] = await conn.query(
      'DELETE FROM user_follow_requests WHERE requester_id = ? AND target_id = ?',
      [requesterId, viewerId]
    );
    if (del.affectedRows !== 1) {
      await conn.rollback();
      return res.status(404).json({ error: 'This request is no longer waiting.' });
    }
    await conn.query(
      'INSERT IGNORE INTO user_follows (follower_id, following_id) VALUES (?, ?)',
      [requesterId, viewerId]
    );
    await conn.commit();
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('acceptFollowRequest error:', err);
    return res.status(500).json({ error: 'Could not accept the request' });
  } finally {
    if (conn) conn.release();
  }

  try {
    const [mine, pending] = await Promise.all([countFollows(viewerId), countFollowRequests(viewerId)]);
    res.on('finish', () => {
      notifyFollowAccepted(viewerId, requesterId).catch((err) =>
        console.error('notifyFollowAccepted error:', err.message));
    });
    res.json({ accepted: true, followersCount: mine.followersCount, followRequestsCount: pending });
  } catch (err) {
    console.error('acceptFollowRequest counts error:', err);
    res.json({ accepted: true });
  }
};

/**
 * POST /api/v1/follow-requests/:userId/decline
 * Drops the request without telling the asker. Declining one that is already
 * gone is fine.
 */
exports.declineFollowRequest = async (req, res) => {
  const viewerId = req.user.id;
  const requesterId = toId(req.params.userId);
  if (!requesterId) return res.status(400).json({ error: 'Invalid user id' });

  try {
    await db.query(
      'DELETE FROM user_follow_requests WHERE requester_id = ? AND target_id = ?',
      [requesterId, viewerId]
    );
    res.json({ declined: true, followRequestsCount: await countFollowRequests(viewerId) });
  } catch (err) {
    console.error('declineFollowRequest error:', err);
    res.status(500).json({ error: 'Could not decline the request' });
  }
};

const followList = (direction) => async (req, res) => {
  const viewerId = req.user.id;
  const userId = toId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user id' });

  // followers: rows pointing at userId, listing the follower;
  // following: rows from userId, listing who they follow.
  const [matchCol, listCol] = direction === 'followers'
    ? ['following_id', 'follower_id']
    : ['follower_id', 'following_id'];

  try {
    const user = await findVisibleUser(userId, viewerId);
    if (!user) return res.status(404).json({ error: 'Player not found' });

    const [rows] = await db.query(
      `SELECT u.id, ${PUBLIC_NAME} AS name, u.username, u.avatar,
              ${FOLLOW_STATUS} AS follow_status
       FROM user_follows f
       JOIN users u ON u.id = f.${listCol}
       WHERE f.${matchCol} = ? AND ${VISIBLE_USER} AND ${NOT_BLOCKED}
       ORDER BY f.created_at DESC, u.id DESC
       LIMIT ?`,
      [viewerId, viewerId, userId, viewerId, viewerId, FOLLOW_LIST_LIMIT]
    );
    res.json({
      users: rows.map((r) => ({
        userId: r.id,
        name: r.name,
        username: r.username || null,
        avatar: r.avatar || null,
        followStatus: r.follow_status,
        isFollowing: r.follow_status === 'following',
        isMe: r.id === viewerId,
      })),
    });
  } catch (err) {
    console.error(`${direction} list error:`, err);
    res.status(500).json({ error: 'Could not load list' });
  }
};

exports.getFollowers = followList('followers');
exports.getFollowing = followList('following');
