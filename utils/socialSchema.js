/**
 * utils/socialSchema.js
 * Tables behind the player social features (follows, recent players, play
 * history). Created at startup by config/database.js; idempotent.
 *
 *   user_follows        — who follows whom: a row is an accepted follow
 *   user_follow_requests — follows waiting for the followed player to accept;
 *                         accepting moves the row into user_follows
 *   user_follow_notifications — last "started following you" push per pair
 *   user_blocks         — who blocked whom; hides both players from each other
 *   user_reports        — a player reported by another, for admins to review
 *   user_game_activity  — one row per (player, game): when they last launched
 *                         it and how often. Feeds a game's "Recent Players"
 *                         tab and a player's play history.
 *
 * analytics_games already records plays, but only the first launch per day
 * and through an unauthenticated endpoint, so it can say neither "who played
 * this most recently" nor be trusted to say who played at all.
 */

async function tableExists(conn, table) {
  const [rows] = await conn.query(
    `SELECT COUNT(*) AS c FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  return rows[0].c > 0;
}

exports.ensureSocialTables = async (conn) => {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS user_follows (
      follower_id  INT NOT NULL,
      following_id INT NOT NULL,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (follower_id, following_id),
      KEY idx_user_follows_following (following_id, created_at),
      FOREIGN KEY (follower_id)  REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // A follow someone asked for and the other player hasn't answered yet.
  // Kept apart from user_follows so every follower count, list and "now
  // playing" push goes on reading accepted follows only. Follows made before
  // requests existed stay in user_follows as accepted.
  await conn.query(`
    CREATE TABLE IF NOT EXISTS user_follow_requests (
      requester_id INT NOT NULL,
      target_id    INT NOT NULL,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (requester_id, target_id),
      KEY idx_follow_requests_target (target_id, created_at),
      FOREIGN KEY (requester_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (target_id)    REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // When each (follower → followed) pair was last announced by push, so an
  // unfollow/refollow loop can't spam the followed player. Kept separately
  // from user_follows because an unfollow deletes that row.
  await conn.query(`
    CREATE TABLE IF NOT EXISTS user_follow_notifications (
      follower_id  INT NOT NULL,
      following_id INT NOT NULL,
      notified_at  DATETIME NOT NULL,
      PRIMARY KEY (follower_id, following_id),
      FOREIGN KEY (follower_id)  REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS user_blocks (
      blocker_id INT NOT NULL,
      blocked_id INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (blocker_id, blocked_id),
      KEY idx_user_blocks_blocked (blocked_id),
      FOREIGN KEY (blocker_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (blocked_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // The snapshot_* columns keep what the profile showed when it was reported,
  // since the player can change it before an admin looks. A report outlives
  // its reporter's account, not the reported player's.
  await conn.query(`
    CREATE TABLE IF NOT EXISTS user_reports (
      id              INT AUTO_INCREMENT PRIMARY KEY,
      reporter_id     INT NULL,
      reported_id     INT NOT NULL,
      reason          VARCHAR(32) NOT NULL,
      details         VARCHAR(500) NULL,
      snapshot_name   VARCHAR(255) NULL,
      snapshot_bio    VARCHAR(500) NULL,
      snapshot_avatar VARCHAR(600) NULL,
      status          ENUM('open','actioned','dismissed') NOT NULL DEFAULT 'open',
      action_taken    VARCHAR(255) NULL,
      resolved_by     INT NULL,
      resolved_at     DATETIME NULL,
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY idx_user_reports_status (status, created_at),
      KEY idx_user_reports_reporter (reporter_id, created_at),
      FOREIGN KEY (reporter_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (reported_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  const activityExisted = await tableExists(conn, 'user_game_activity');
  await conn.query(`
    CREATE TABLE IF NOT EXISTS user_game_activity (
      user_id         INT NOT NULL,
      game_id         INT NOT NULL,
      first_played_at DATETIME NOT NULL,
      last_played_at  DATETIME NOT NULL,
      play_count      INT NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, game_id),
      KEY idx_activity_game_recent (game_id, last_played_at),
      KEY idx_activity_user_recent (user_id, last_played_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // First run only: seed from the play analytics we already have, so Recent
  // Players and play histories aren't empty until everyone plays again.
  if (!activityExisted) {
    const [res] = await conn.query(`
      INSERT IGNORE INTO user_game_activity (user_id, game_id, first_played_at, last_played_at, play_count)
      SELECT ag.user_id, ag.game_id,
             MIN(TIMESTAMP(ag.event_date, ag.event_time)),
             MAX(TIMESTAMP(ag.event_date, ag.event_time)),
             COUNT(*)
      FROM analytics_games ag
      JOIN users u ON u.id = ag.user_id
      JOIN games g ON g.id = ag.game_id
      WHERE ag.user_id IS NOT NULL AND ag.game_id IS NOT NULL
      GROUP BY ag.user_id, ag.game_id
    `);
    console.log(`  ✅ Database Migrator: Created user_game_activity (backfilled ${res.affectedRows} rows)`);
  }
};
