const db = require('../../config/database');
const { containsBlockedWord } = require('../../utils/moderation');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { verifyServerAuthCode, GpgsError } = require('../../utils/gpgs');
const { verifyIdentity: verifyGameCenterIdentity, GameCenterError } = require('../../utils/gamecenter');
const { grantAchievement } = require('../../utils/achievements');
const { isTodaysDailyPick, handleDailyPickPlay } = require('./dailyPickApi');
const { toLocalDateStr } = require('../../utils/dates');
const { countFollows, countFollowRequests } = require('./socialApi');
const { SELECT_PREFS, prefsFromRow } = require('../../utils/notificationPrefs');

const accessSecret = process.env.JWT_SECRET || 'playmist_jwt_access_secret_123';
const refreshSecret = process.env.JWT_REFRESH_SECRET || 'playmist_jwt_refresh_secret_123';

// Players have no password, so the refresh token is their account on a device
// that can't recover it another way (iOS without Game Center, Android without
// Play Games). Each /auth/refresh hands out a new one, so the 90 days run from
// the player's last visit, not from sign-up.
const ACCESS_TOKEN_TTL  = '1h';
const REFRESH_TOKEN_TTL = '90d';

const issueTokens = (id, username) => ({
  accessToken:  jwt.sign({ id, username }, accessSecret,  { expiresIn: ACCESS_TOKEN_TTL }),
  refreshToken: jwt.sign({ id, username }, refreshSecret, { expiresIn: REFRESH_TOKEN_TTL }),
});

// A user-uploaded profile picture (stored in our R2 bucket under avatars/)
// always wins over the Play Games portrait — PGS syncs must never clobber it.
const isCustomAvatar = (url) => {
  const { keyFromUrl } = require('../../config/r2');
  const key = keyFromUrl(url);
  return !!key && key.startsWith('avatars/');
};

exports.checkUsername = async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) {
      return res.status(400).json({ error: 'Username is required' });
    }
    // Shown to every player, so an offensive one counts as not available.
    if (containsBlockedWord(username)) return res.json({ taken: true });

    const [rows] = await db.query(
      'SELECT id FROM users WHERE username = ?',
      [username]
    );

    return res.json({ taken: rows.length > 0 });
  } catch (err) {
    console.error('checkUsername error:', err);
    return res.status(500).json({ error: err.message });
  }
};

exports.register = async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) {
      return res.status(400).json({ error: 'Username is required' });
    }

    if (containsBlockedWord(username)) {
      return res.status(400).json({ error: 'That username isn’t allowed' });
    }

    const email = `${username}@playmist.local`;

    // Double check if username or email already exists
    const [existing] = await db.query(
      'SELECT id FROM users WHERE username = ? OR email = ?',
      [username, email]
    );

    if (existing.length > 0) {
      return res.status(400).json({ error: 'Username is already taken' });
    }

    // Insert user (password_hash and avatar can be null)
    const [result] = await db.query(
      'INSERT INTO users (username, email) VALUES (?, ?)',
      [username, email]
    );

    const userId = result.insertId;

    const { accessToken, refreshToken } = issueTokens(userId, username);

    return res.json({
      success: true,
      user: {
        id: userId,
        username,
        credits: 1000
      },
      accessToken,
      refreshToken
    });
  } catch (err) {
    console.error('register error:', err);
    return res.status(500).json({ error: err.message });
  }
};

exports.refresh = async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      return res.status(400).json({ error: 'Refresh token is required' });
    }

    jwt.verify(refreshToken, refreshSecret, async (err, decoded) => {
      if (err) {
        return res.status(403).json({ error: 'Invalid or expired refresh token' });
      }

      // A deleted account's refresh token must not keep minting access tokens.
      try {
        const [rows] = await db.query('SELECT id FROM users WHERE id = ?', [decoded.id]);
        if (!rows.length) return res.status(403).json({ error: 'Account no longer exists' });
      } catch (dbErr) {
        console.error('refresh user check failed:', dbErr);
        return res.status(500).json({ error: 'Could not refresh session' });
      }

      // A new refresh token too (older apps ignore it), so an active
      // player's session never runs out.
      return res.json(issueTokens(decoded.id, decoded.username));
    });
  } catch (err) {
    console.error('refresh token error:', err);
    return res.status(500).json({ error: err.message });
  }
};

// Build a unique username, preferring the PGS gamer tag. Identity uniqueness is
// guaranteed by gpgs_player_id, so on a display-name collision we disambiguate
// rather than reject.
async function resolveUniqueUsername(desired, playerId, excludeUserId = null) {
  const base = (desired || '').trim().slice(0, 60) || 'Player';
  const pid = String(playerId);
  const candidates = [
    base,
    `${base.slice(0, 50)} #${pid.slice(-4)}`,
    `${base.slice(0, 40)} #${pid.slice(-8)}`,
  ];
  for (const name of candidates) {
    const [rows] = await db.query(
      excludeUserId
        ? 'SELECT id FROM users WHERE username = ? AND id <> ?'
        : 'SELECT id FROM users WHERE username = ?',
      excludeUserId ? [name, excludeUserId] : [name]
    );
    if (rows.length === 0) return name;
  }
  // Last resort: guaranteed-unique fallback.
  return `${base.slice(0, 40)} #${Date.now().toString(36)}`;
}

// POST /api/v1/auth/gpgs — durable identity via Google Play Games Services.
// The client sends a one-time PGS server auth code; we verify it with Google,
// then recover the existing account bound to that player ID (so credits survive
// cache-clears/reinstalls) or create a fresh durable account. Either way the
// username is synced to the PGS gamer tag.
exports.gpgsAuth = async (req, res) => {
  try {
    const { authCode } = req.body;
    if (!authCode) {
      return res.status(400).json({ error: 'authCode is required' });
    }

    // Verify with Google → authoritative player identity (never trust the client).
    let playerId, displayName, avatarUrl;
    try {
      ({ playerId, displayName, avatarUrl } = await verifyServerAuthCode(authCode));
    } catch (err) {
      if (err instanceof GpgsError) {
        const status = err.reason === 'config'  ? 503
                     : err.reason === 'network' ? 502
                     : 401;
        return res.status(status).json({ error: err.message, reason: err.reason });
      }
      throw err;
    }

    const [existing] = await db.query(
      'SELECT id, username, avatar FROM users WHERE gpgs_player_id = ?',
      [playerId]
    );

    let userId, username;
    if (existing.length) {
      // Recovery: a durable account already exists for this player.
      userId = existing[0].id;
      username = existing[0].username;
      if (displayName) {
        const synced = await resolveUniqueUsername(displayName, playerId, userId);
        if (synced !== existing[0].username) {
          await db.query('UPDATE users SET username = ? WHERE id = ?', [synced, userId]);
          username = synced;
        }
      }
    } else {
      // New durable account — still zero friction for the player.
      username = await resolveUniqueUsername(displayName, playerId);
      const email = `gpgs_${playerId}@playmist.local`;
      const [result] = await db.query(
        'INSERT INTO users (username, email, gpgs_player_id) VALUES (?, ?, ?)',
        [username, email, playerId]
      );
      userId = result.insertId;
    }

    // Keep the Play Games profile portrait in sync. Best-effort — never fail
    // auth over an avatar, and never overwrite a custom-uploaded picture.
    if (avatarUrl && avatarUrl !== (existing[0]?.avatar ?? null)
        && !isCustomAvatar(existing[0]?.avatar)) {
      try {
        await db.query('UPDATE users SET avatar = ? WHERE id = ?', [avatarUrl, userId]);
      } catch (avErr) {
        console.warn('gpgsAuth avatar sync failed:', avErr.message);
      }
    }

    const [urows] = await db.query('SELECT credits, avatar FROM users WHERE id = ?', [userId]);
    const credits = urows.length ? urows[0].credits : 1000;
    const avatar  = urows.length ? urows[0].avatar : null;

    const { accessToken, refreshToken } = issueTokens(userId, username);

    return res.json({
      success: true,
      recovered: existing.length > 0,
      user: { id: userId, username, credits, avatar },
      accessToken,
      refreshToken,
    });
  } catch (err) {
    console.error('gpgsAuth error:', err);
    return res.status(500).json({ error: err.message });
  }
};

// Maps a Game Center verification failure to an HTTP status: 502 when Apple
// could not be reached (worth a retry), 401 when the proof itself is bad.
function gameCenterFailure(res, err) {
  if (!(err instanceof GameCenterError)) throw err;
  const status = err.reason === 'network' ? 502 : 401;
  return res.status(status).json({ error: err.message, reason: err.reason });
}

// POST /api/v1/auth/gamecenter — durable identity via Apple Game Center, the iOS
// counterpart of /auth/gpgs. The client sends the identity-verification
// signature from GKLocalPlayer; we verify it against Apple's certificate, then
// recover the account bound to that teamPlayerID or create one. Same response
// shape as /auth/gpgs.
exports.gamecenterAuth = async (req, res) => {
  try {
    let playerId;
    try {
      ({ playerId } = await verifyGameCenterIdentity(req.body));
    } catch (err) {
      return gameCenterFailure(res, err);
    }

    const [existing] = await db.query(
      'SELECT id, username FROM users WHERE gamecenter_player_id = ?',
      [playerId]
    );

    let userId, username;
    if (existing.length) {
      userId = existing[0].id;
      username = existing[0].username;
    } else {
      // The display name is not signed by Apple; it only seeds the handle.
      const displayName = typeof req.body.displayName === 'string' ? req.body.displayName : '';
      username = await resolveUniqueUsername(displayName, playerId.replace(/\W/g, ''));
      const email = `gc_${crypto.createHash('sha256').update(playerId).digest('hex').slice(0, 24)}@playmist.local`;
      const [result] = await db.query(
        'INSERT INTO users (username, email, gamecenter_player_id) VALUES (?, ?, ?)',
        [username, email, playerId]
      );
      userId = result.insertId;
    }

    const [urows] = await db.query('SELECT credits, avatar FROM users WHERE id = ?', [userId]);
    const credits = urows.length ? urows[0].credits : 1000;
    const avatar  = urows.length ? urows[0].avatar : null;

    const { accessToken, refreshToken } = issueTokens(userId, username);

    return res.json({
      success: true,
      recovered: existing.length > 0,
      user: { id: userId, username, credits, avatar },
      accessToken,
      refreshToken,
    });
  } catch (err) {
    console.error('gamecenterAuth error:', err);
    return res.status(500).json({ error: err.message });
  }
};

// POST /api/v1/auth/gamecenter/link — binds the signed-in account to the
// verified Game Center player, so an account made before Game Center sign-in
// (or on a device without it) is recoverable too. Never moves a player that is
// already bound to a different account: that returns 409 and changes nothing.
exports.gamecenterLink = async (req, res) => {
  try {
    let playerId;
    try {
      ({ playerId } = await verifyGameCenterIdentity(req.body));
    } catch (err) {
      return gameCenterFailure(res, err);
    }

    const userId = req.user.id;
    const [owner] = await db.query('SELECT id FROM users WHERE gamecenter_player_id = ?', [playerId]);
    if (owner.length && owner[0].id !== userId) {
      return res.status(409).json({ error: 'This Game Center player belongs to another account', linked: false });
    }
    if (!owner.length) {
      const [result] = await db.query(
        'UPDATE users SET gamecenter_player_id = ? WHERE id = ? AND gamecenter_player_id IS NULL',
        [playerId, userId]
      );
      if (!result.affectedRows) {
        // The account exists but is bound to a different Game Center player.
        const [me] = await db.query('SELECT id FROM users WHERE id = ?', [userId]);
        if (!me.length) return res.status(404).json({ error: 'Account not found', linked: false });
        return res.status(409).json({ error: 'This account is linked to another Game Center player', linked: false });
      }
    }
    return res.json({ success: true, linked: true });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'This Game Center player belongs to another account', linked: false });
    }
    console.error('gamecenterLink error:', err);
    return res.status(500).json({ error: err.message });
  }
};

// POST /api/v1/auth/gpgs/avatar — refresh the Play Games portrait for an
// already-authenticated session. /auth/gpgs (the only other place the avatar
// is fetched from Google) runs solely at onboarding, so accounts created
// before the avatar sync — or players who later change their portrait — need
// this lightweight path. It never re-issues tokens and only touches the row
// when the verified player is this account's anchor.
exports.gpgsSyncAvatar = async (req, res) => {
  try {
    const { authCode } = req.body;
    if (!authCode) {
      return res.status(400).json({ error: 'authCode is required' });
    }

    let playerId, avatarUrl;
    try {
      ({ playerId, avatarUrl } = await verifyServerAuthCode(authCode));
    } catch (err) {
      if (err instanceof GpgsError) {
        const status = err.reason === 'config'  ? 503
                     : err.reason === 'network' ? 502
                     : 401;
        return res.status(status).json({ error: err.message, reason: err.reason });
      }
      throw err;
    }

    const [rows] = await db.query(
      'SELECT gpgs_player_id, avatar FROM users WHERE id = ?',
      [req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    if (rows[0].gpgs_player_id !== playerId) {
      // The signed-in Play Games player isn't this account's anchor — never
      // cross-pollinate portraits between identities.
      return res.status(409).json({ error: 'Play Games player does not match this account' });
    }

    // A custom-uploaded picture always wins — the launch-time PGS portrait
    // refresh must not clobber it (this runs silently on every app open).
    if (isCustomAvatar(rows[0].avatar)) {
      return res.json({ avatar: rows[0].avatar });
    }

    if (avatarUrl && avatarUrl !== rows[0].avatar) {
      await db.query('UPDATE users SET avatar = ? WHERE id = ?', [avatarUrl, req.user.id]);
    }
    return res.json({ avatar: avatarUrl || rows[0].avatar || null });
  } catch (err) {
    console.error('gpgsSyncAvatar error:', err);
    return res.status(500).json({ error: err.message });
  }
};

/**
 * DELETE /api/v1/user/account
 * Permanently deletes the signed-in player's account (App Store guideline
 * 5.1.1(v); Play's account-deletion policy).
 *
 * Every per-user table (credits ledger, saves, XP, achievements, ratings, push
 * tokens, notification reads, demo feedback…) references users(id) ON DELETE
 * CASCADE, so deleting the users row removes them. Analytics, tickets and
 * feedback are ON DELETE SET NULL: kept, but no longer tied to anyone. Those
 * three FKs were added by try/catch migrations on older databases, so the
 * unlink is also done explicitly in case an FK is missing.
 *
 * Signing in again with the same Play Games account afterwards creates a new,
 * empty account: gpgs_player_id is freed with the row.
 */
exports.deleteAccount = async (req, res) => {
  const userId = req.user.id;
  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.query('SELECT avatar FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'User not found' });
    }

    for (const table of ['analytics_games', 'analytics_app', 'tickets', 'feedbacks']) {
      await conn.query(`UPDATE ${table} SET user_id = NULL WHERE user_id = ?`, [userId]);
    }
    await conn.query('DELETE FROM users WHERE id = ?', [userId]);
    await conn.commit();

    // A custom avatar lives in our R2 bucket; a PGS portrait is Google's.
    if (isCustomAvatar(rows[0].avatar)) {
      const { deleteObject, keyFromUrl } = require('../../config/r2');
      deleteObject(keyFromUrl(rows[0].avatar))
        .catch((e) => console.warn('deleteAccount avatar cleanup failed:', e.message));
    }

    console.log(`Account ${userId} deleted at the user's request`);
    return res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('deleteAccount error:', err);
    return res.status(500).json({ error: 'Could not delete the account. Please try again.' });
  } finally {
    if (conn) conn.release();
  }
};

exports.getProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const [rows] = await db.query(
      `SELECT id, username, display_name, bio, email, email_verified,
              credits, xp, level, avatar, ads_free_until,
              (ads_free_until IS NOT NULL AND ads_free_until > NOW()) AS ads_free_active,
              current_streak, longest_streak, last_streak_date, ${SELECT_PREFS}
       FROM users WHERE id = ?`,
      [userId]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    const u = rows[0];
    // Follow counts are additive: a failure here must not break the profile
    // (it carries the Energy balance), so fall back to leaving them out.
    const follows = await countFollows(userId).catch((err) => {
      console.warn('getProfile follow counts failed:', err.message);
      return {};
    });
    const followRequestsCount = await countFollowRequests(userId).catch((err) => {
      console.warn('getProfile follow requests count failed:', err.message);
      return undefined;
    });
    const today    = toLocalDateStr();
    const lastDate = u.last_streak_date ? toLocalDateStr(u.last_streak_date) : null;

    return res.json({
      id:            u.id,
      username:      u.username,
      displayName:   u.display_name || null,
      bio:           u.bio || null,
      // Registration stores a <username>@playmist.local stub — only a
      // verified, user-entered address is ever exposed to the client.
      email:         u.email_verified ? u.email : null,
      emailVerified: !!u.email_verified,
      credits:       u.credits,
      // adFree: ad-free time from a ₹99+ Energy pack is still running.
      adsFreeUntil:  u.ads_free_active ? u.ads_free_until : null,
      adFree:        !!u.ads_free_active,
      xp:            u.xp    ?? 0,
      level:         u.level ?? 1,
      avatar:        u.avatar || null,
      currentStreak: u.current_streak  ?? 0,
      longestStreak: u.longest_streak  ?? 0,
      claimedToday:  lastDate === today,
      notificationPrefs: prefsFromRow(u),
      ...follows,
      followRequestsCount,
    });
  } catch (err) {
    console.error('getProfile error:', err);
    return res.status(500).json({ error: err.message });
  }
};

exports.deductCredits = async (req, res) => {
  try {
    const userId = req.user.id;
    const { gameId } = req.body;

    if (!gameId) {
      return res.status(400).json({ error: 'gameId is required' });
    }

    const [games] = await db.query(
      'SELECT credits_cost, type, release_stage, demo_enabled, demo_zip_url FROM games WHERE id = ?',
      [gameId]
    );

    if (!games.length) {
      return res.status(404).json({ error: 'Game not found' });
    }

    // In-development titles are playable only as a published demo, and only
    // ever for free. Enforced here rather than in the UI: this is the single
    // point every session must pass through, so a stale client, a replayed
    // request or a deep link cannot start an unreleased build.
    const isDemoSession = games[0].release_stage === 'in_development';
    if (isDemoSession && !(games[0].demo_enabled && games[0].demo_zip_url)) {
      return res.status(403).json({ error: 'This game is not available yet' });
    }

    // Check if this is today's daily pick — server-authoritative, client cannot fake it.
    // Wrapped in try/catch: if the daily_picks table doesn't exist yet (migrations pending)
    // we degrade gracefully instead of crashing the whole deduction.
    let freeToday = false;
    try { freeToday = await isTodaysDailyPick(gameId); } catch (_) {}

    const baseCost  = games[0].credits_cost !== null
      ? games[0].credits_cost
      : (games[0].type === 'premium' ? 25 : 5);
    // Demos are always free — charging players to test an unfinished game
    // inverts the favour being asked of them.
    const cost = (freeToday || isDemoSession) ? 0 : baseCost;

    if (cost > 0) {
      // Atomic conditional deduction — prevents double-spend under concurrent requests
      const [result] = await db.query(
        `UPDATE users
         SET credits = COALESCE(credits, 1000) - ?
         WHERE id = ? AND COALESCE(credits, 1000) >= ?`,
        [cost, userId, cost]
      );

      if (result.affectedRows === 0) {
        const [users] = await db.query('SELECT credits FROM users WHERE id = ?', [userId]);
        if (!users.length) return res.status(404).json({ error: 'User not found' });
        const balance = users[0].credits !== null ? users[0].credits : 1000;
        return res.status(400).json({ error: 'Insufficient credits', balance, cost });
      }
    }

    const [updated] = await db.query('SELECT credits, xp, level FROM users WHERE id = ?', [userId]);

    // Record the transaction.
    // Demo sessions are logged as 'other', NOT 'game'. Daily-challenge progress
    // and the play-count achievements below both count rows with source='game',
    // and a demo is free and unlimited — logging it as a game play would let a
    // player farm challenge rewards by relaunching the same demo. The play is
    // still captured for analytics via /api/analytics/game-play.
    try {
      await db.query(
        `INSERT INTO credit_transactions (user_id, game_id, credits_used, source)
         VALUES (?, ?, ?, ?)`,
        [userId, gameId, cost, isDemoSession ? 'other' : 'game']
      );
    } catch (txErr) {
      console.error('Failed to log credit transaction:', txErr.message);
    }

    // Fire achievement checks (non-blocking — failures don't affect the response)
    // Skipped entirely for demos: "play 5 different games" should mean five
    // finished games, not five unreleased builds.
    const newAchievements = [];
    try {
      if (!isDemoSession) {
        // Count total distinct games played by this user
        const [playCount] = await db.query(
          `SELECT COUNT(DISTINCT game_id) AS c FROM credit_transactions
           WHERE user_id = ? AND source = 'game'`,
          [userId]
        );
        const total = playCount[0].c;

        if (total === 1) {
          const r = await grantAchievement(userId, 'first_game'); if (r.granted) newAchievements.push(r.achievement);
        }
        if (total >= 5) {
          const r = await grantAchievement(userId, 'games_5');   if (r.granted) newAchievements.push(r.achievement);
        }
        if (total >= 25) {
          const r = await grantAchievement(userId, 'games_25');  if (r.granted) newAchievements.push(r.achievement);
        }
        if (games[0].type === 'premium') {
          const r = await grantAchievement(userId, 'first_premium'); if (r.granted) newAchievements.push(r.achievement);
        }
        if (freeToday) {
          const r = await handleDailyPickPlay(userId, gameId);   if (r.granted) newAchievements.push(r.achievement);
        }
      }
    } catch (achErr) {
      console.error('Achievement check error:', achErr.message);
    }

    // Re-fetch updated credits/xp/level after potential achievement grants
    const [final] = await db.query('SELECT credits, xp, level FROM users WHERE id = ?', [userId]);

    return res.json({
      success:         true,
      balance:         final[0].credits,
      cost,
      freeToday,
      xp:              final[0].xp,
      level:           final[0].level,
      newAchievements,
    });
  } catch (err) {
    console.error('deductCredits error:', err);
    return res.status(500).json({ error: err.message });
  }
};

exports.getTransactions = async (req, res) => {
  try {
    const userId = req.user.id;
    const [rows] = await db.query(
      `SELECT t.id, t.credits_used, t.created_at, t.source, g.title AS gamename, g.id AS game_id
       FROM credit_transactions t
       LEFT JOIN games g ON t.game_id = g.id
       WHERE t.user_id = ?
       ORDER BY t.created_at DESC`,
      [userId]
    );
    return res.json(rows);
  } catch (err) {
    console.error('getTransactions API error:', err);
    return res.status(500).json({ error: err.message });
  }
};
