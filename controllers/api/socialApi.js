/**
 * controllers/api/socialApi.js
 * Player social features for the mobile app (tables: utils/socialSchema.js).
 *
 *   POST   /api/v1/games/:gameId/played        a launch: record it, tell followers
 *   GET    /api/v1/games/:gameId/recent-players last 20 players of a game
 *   GET    /api/v1/users/:userId/profile        public profile + play history
 *   POST   /api/v1/users/:userId/follow         follow (no approval step)
 *   DELETE /api/v1/users/:userId/follow         unfollow
 *   GET    /api/v1/users/:userId/followers      who follows them
 *   GET    /api/v1/users/:userId/following      who they follow
 *
 * Pushes: "X is now playing Y" to a player's followers (recordPlay) and
 * "X has started following you!" to a newly followed player (follow).
 *
 * Public identity: a player's display_name once set, else their username —
 * the same rule as the leaderboard (gameXpApi.getLeaderboard).
 * Test Lab accounts (is_test_account) and deactivated users never appear.
 */
const db = require('../../config/database');
const fcm = require('../../utils/fcm');
const { formatImagePath } = require('../../utils/images');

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

async function findVisibleUser(userId, viewerId) {
  const [rows] = await db.query(
    `SELECT u.id, ${PUBLIC_NAME} AS name, u.avatar, u.level, u.created_at
     FROM users u
     WHERE u.id = ? AND (u.id = ? OR (${VISIBLE_USER}))`,
    [userId, viewerId]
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
       WHERE a.game_id = ? AND ${VISIBLE_USER}
       ORDER BY a.last_played_at DESC, a.user_id DESC
       LIMIT ?`,
      [gameId, RECENT_PLAYERS_LIMIT]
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
 * What any player may see about another: name, photo, level, follow counts,
 * whether the caller follows them, and what they've been playing.
 */
exports.getPublicProfile = async (req, res) => {
  const viewerId = req.user.id;
  const userId = toId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user id' });

  try {
    const user = await findVisibleUser(userId, viewerId);
    if (!user) return res.status(404).json({ error: 'Player not found' });

    const [counts, [followRows], [history]] = await Promise.all([
      countFollows(userId),
      db.query(
        'SELECT 1 FROM user_follows WHERE follower_id = ? AND following_id = ?',
        [viewerId, userId]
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

    res.json({
      id: user.id,
      name: user.name,
      avatar: user.avatar || null,
      level: user.level ?? 1,
      memberSince: iso(user.created_at),
      isMe: user.id === viewerId,
      isFollowing: followRows.length > 0,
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

// ─── Follows ────────────────────────────────────────────────────────────────

const setFollow = (follow) => async (req, res) => {
  const followerId = req.user.id;
  const userId = toId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user id' });
  if (userId === followerId) return res.status(400).json({ error: 'You can’t follow yourself' });

  try {
    if (follow) {
      const user = await findVisibleUser(userId, followerId);
      if (!user) return res.status(404).json({ error: 'Player not found' });
      const [ins] = await db.query(
        'INSERT IGNORE INTO user_follows (follower_id, following_id) VALUES (?, ?)',
        [followerId, userId]
      );
      // Only a follow that is new: a repeated tap (row already there) is silent.
      // Sent after the response, like the "now playing" push.
      if (ins.affectedRows === 1) {
        res.on('finish', () => {
          notifyNewFollower(followerId, userId).catch((err) =>
            console.error('notifyNewFollower error:', err.message));
        });
      }
    } else {
      await db.query(
        'DELETE FROM user_follows WHERE follower_id = ? AND following_id = ?',
        [followerId, userId]
      );
    }
    // Counts for both sides, so the app can update the profile being viewed
    // and the caller's own "following" number without another round trip.
    const [theirs, mine] = await Promise.all([countFollows(userId), countFollows(followerId)]);
    res.json({
      isFollowing: follow,
      followersCount: theirs.followersCount,
      myFollowingCount: mine.followingCount,
    });
  } catch (err) {
    console.error(`${follow ? 'follow' : 'unfollow'} error:`, err);
    res.status(500).json({ error: 'Could not update follow' });
  }
};

// Push "<name> has started following you!" to the followed player, with the
// follower's profile photo as the image. Skipped for Test Lab / deactivated
// followers, and when this same pair was already announced within
// FOLLOW_NOTIFY_COOLDOWN_HOURS (unfollow-refollow can't spam). Returns whether
// a push was attempted.
async function notifyNewFollower(followerId, followingId) {
  const [[follower]] = await db.query(
    `SELECT u.id, ${PUBLIC_NAME} AS name, u.avatar FROM users u
     WHERE u.id = ? AND ${VISIBLE_USER}`,
    [followerId]
  );
  if (!follower) return false;

  // The followed player turned these off. Not stamped, so turning them back
  // on doesn't mute a follow that happened meanwhile for the cooldown.
  const [[target]] = await db.query('SELECT notify_new_follower FROM users WHERE id = ?', [followingId]);
  if (!target || target.notify_new_follower === 0) return false;

  // Read, then stamp. (A single conditional upsert can't tell "left alone"
  // from "inserted": mysql2 connects with FOUND_ROWS, so both report
  // affectedRows 1.) The app sends one follow per player at a time, so the
  // gap between the two queries isn't a practical race.
  const [[recent]] = await db.query(
    `SELECT 1 AS hit FROM user_follow_notifications
     WHERE follower_id = ? AND following_id = ? AND notified_at > NOW() - INTERVAL ? HOUR`,
    [followerId, followingId, FOLLOW_NOTIFY_COOLDOWN_HOURS]
  );
  if (recent) return false;
  await db.query(
    `INSERT INTO user_follow_notifications (follower_id, following_id, notified_at)
     VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE notified_at = NOW()`,
    [followerId, followingId]
  );

  await fcm.sendToUsers([followingId], exports.buildNewFollowerNotification(follower));
  return true;
}
exports.notifyNewFollower = notifyNewFollower;

exports.buildNewFollowerNotification = (follower) => ({
  title: '👋 New follower',
  body: `${follower.name} has started following you!`,
  // The follower's photo (R2 upload or Play Games portrait); none → text only.
  imageUrl: follower.avatar || null,
  data: { type: 'new_follower', user_id: follower.id },
});

exports.follow = setFollow(true);
exports.unfollow = setFollow(false);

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
      `SELECT u.id, ${PUBLIC_NAME} AS name, u.avatar,
              EXISTS(SELECT 1 FROM user_follows mf
                     WHERE mf.follower_id = ? AND mf.following_id = u.id) AS is_following
       FROM user_follows f
       JOIN users u ON u.id = f.${listCol}
       WHERE f.${matchCol} = ? AND ${VISIBLE_USER}
       ORDER BY f.created_at DESC, u.id DESC
       LIMIT ?`,
      [viewerId, userId, FOLLOW_LIST_LIMIT]
    );
    res.json({
      users: rows.map((r) => ({
        userId: r.id,
        name: r.name,
        avatar: r.avatar || null,
        isFollowing: !!r.is_following,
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
