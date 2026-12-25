/**
 * utils/migrate.js
 * Idempotent DB migrations — safe to call on every server start.
 * Uses information_schema checks so re-runs are no-ops.
 */
const db = require('../config/database');
const { slugBase } = require('./slugs');

const migrateColumn = async (table, column, definition) => {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (rows[0].c === 0) {
    await db.query(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${definition}`);
    return true;
  }
  return false;
};

const migrateIndex = async (table, indexName, alterClause) => {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS c FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [table, indexName]
  );
  if (rows[0].c === 0) await db.query(`ALTER TABLE \`${table}\` ${alterClause}`);
};

/**
 * Fills in `slug` for rows that predate the column, deduplicating within each
 * scope (a developer's portfolio, a project's docs). Runs once — rows with a
 * slug are skipped, so re-running migrations is free.
 */
const backfillSlugs = async (table, titleColumn, scopeColumn) => {
  const [rows] = await db.query(
    `SELECT id, ${scopeColumn} AS scope, ${titleColumn} AS title
     FROM \`${table}\` WHERE slug IS NULL OR slug = '' ORDER BY id ASC`
  );
  if (!rows.length) return;

  // Seed the taken set from slugs already stored, so a backfilled row can
  // never collide with one created after the column landed.
  const [existing] = await db.query(
    `SELECT ${scopeColumn} AS scope, slug FROM \`${table}\` WHERE slug IS NOT NULL AND slug <> ''`
  );
  const taken = new Map();
  const seen = (scope) => {
    const key = String(scope);
    if (!taken.has(key)) taken.set(key, new Set());
    return taken.get(key);
  };
  for (const row of existing) seen(row.scope).add(row.slug);

  for (const row of rows) {
    const root = slugBase(row.title, `${table.replace(/^developer_/, '')}-${row.id}`);
    const used = seen(row.scope);
    let slug = root;
    let n = 1;
    while (used.has(slug)) slug = `${root}-${++n}`;
    used.add(slug);
    await db.query(`UPDATE \`${table}\` SET slug = ? WHERE id = ?`, [slug, row.id]);
  }
  console.log(`   ↳ backfilled ${rows.length} slug(s) on ${table}`);
};

exports.runMigrations = async () => {
  try {
    // ── sessions: express-session store (utils/sessionStore.js) ──────────────
    // First, so a failure further down can never leave logins without a table.
    await db.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid     VARCHAR(128) NOT NULL PRIMARY KEY,
        expires BIGINT       NOT NULL,
        data    MEDIUMTEXT   NOT NULL,
        KEY idx_expires (expires)
      )
    `);

    // ── analytics_games ───────────────────────────────────────────────────────
    const [agCols] = await db.query(
      `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'analytics_games' AND COLUMN_NAME = 'user_id'`
    );
    if (agCols[0].c === 0) {
      await db.query('ALTER TABLE analytics_games ADD COLUMN user_id INT DEFAULT NULL AFTER game_id');
      try { await db.query('ALTER TABLE analytics_games ADD FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL'); } catch (_) {}
    }

    // ── analytics_app ─────────────────────────────────────────────────────────
    const [aaCols] = await db.query(
      `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'analytics_app' AND COLUMN_NAME = 'user_id'`
    );
    if (aaCols[0].c === 0) {
      await db.query('ALTER TABLE analytics_app ADD COLUMN user_id INT DEFAULT NULL AFTER device');
      try { await db.query('ALTER TABLE analytics_app ADD FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL'); } catch (_) {}
    }

    // ── games columns ─────────────────────────────────────────────────────────
    await migrateColumn('games', 'zip_url',               'VARCHAR(500) DEFAULT NULL AFTER play_url');
    await migrateColumn('games', 'secondary_thumbnail',   'VARCHAR(500) DEFAULT NULL AFTER thumbnail_url');
    await migrateColumn('games', 'promotional_thumbnail', 'VARCHAR(500) DEFAULT NULL AFTER secondary_thumbnail');
    await migrateColumn('games', 'is_featured',           'TINYINT(1) DEFAULT 0 AFTER is_active');
    // Exact build (zip) size captured automatically at upload time; the legacy
    // varchar `size` column keeps the human-readable form for old clients.
    await migrateColumn('games', 'size_bytes',            'BIGINT DEFAULT NULL AFTER size');
    // playmist.html beside the build: the website's shared loading screen (utils/webLoader.js)
    await migrateColumn('games', 'loader_url',            'VARCHAR(500) DEFAULT NULL AFTER play_url');

    // ── Release stage: the game lifecycle dimension ───────────────────────────
    // 'live' (default — every pre-existing row) behaves exactly as before.
    // 'in_development' titles are served ONLY by /api/v1/coming-soon-games and
    // are forced to is_active = 0, which keeps them out of the mobile catalog,
    // the public website, the sitemap and the daily pick (all filter is_active).
    await migrateColumn('games', 'release_stage',
      "ENUM('live','in_development') NOT NULL DEFAULT 'live' AFTER is_featured");
    // Free-text window shown on the Coming Soon card ("Q1 2027", "Winter 2026")
    await migrateColumn('games', 'expected_release',  'VARCHAR(40) DEFAULT NULL AFTER release_stage');
    // Decides which 5 in-development titles surface, and in what order
    await migrateColumn('games', 'coming_soon_rank',  'INT DEFAULT 0 AFTER expected_release');

    // ── Demo builds ───────────────────────────────────────────────────────────
    // Kept in their own columns so publishing a demo never touches zip_url /
    // version / size_bytes — the real build's fields stay clean, and shipping
    // the finished game doesn't have to undo anything the demo wrote.
    await migrateColumn('games', 'demo_zip_url', 'VARCHAR(500) DEFAULT NULL AFTER coming_soon_rank');
    await migrateColumn('games', 'demo_version', "VARCHAR(20) DEFAULT '0.1.0' AFTER demo_zip_url");
    await migrateColumn('games', 'demo_enabled', 'TINYINT(1) DEFAULT 0 AFTER demo_version');
    await migrateColumn('games', 'demo_size_bytes', 'BIGINT DEFAULT NULL AFTER demo_enabled');

    // How to play — supplied by the developer on the submit form and synced
    // over when their store listing is submitted. Rendered on the game page.
    await migrateColumn('games', 'controls', 'TEXT DEFAULT NULL AFTER long_description');

    // ── users columns ─────────────────────────────────────────────────────────
    await migrateColumn('users', 'credits',         'INT DEFAULT 1000 AFTER avatar');
    await db.query('UPDATE users SET credits = 1000 WHERE credits IS NULL');
    await migrateColumn('users', 'xp',              'INT DEFAULT 0 AFTER credits');
    await migrateColumn('users', 'level',           'INT DEFAULT 1 AFTER xp');
    await migrateColumn('users', 'current_streak',  'INT DEFAULT 0 AFTER level');
    await migrateColumn('users', 'longest_streak',  'INT DEFAULT 0 AFTER current_streak');
    await migrateColumn('users', 'last_streak_date','DATE DEFAULT NULL AFTER longest_streak');
    // Profile settings: editable display identity (handle stays immutable)
    await migrateColumn('users', 'display_name',    'VARCHAR(80) DEFAULT NULL AFTER username');
    await migrateColumn('users', 'bio',             'VARCHAR(200) DEFAULT NULL AFTER display_name');
    // Voluntary verified email — registration only sets a <username>@playmist.local stub
    await migrateColumn('users', 'email_verified',  'TINYINT(1) DEFAULT 0 AFTER email');

    // ── credit_transactions ───────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS credit_transactions (
        id                INT PRIMARY KEY AUTO_INCREMENT,
        user_id           INT NOT NULL,
        game_id           INT DEFAULT NULL,
        credits_used      INT NOT NULL,
        ad_transaction_id VARCHAR(255) DEFAULT NULL UNIQUE,
        source            ENUM('game','ad','streak','achievement','challenge','welcome','other') DEFAULT 'game',
        created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE SET NULL
      )
    `);

    // Make game_id nullable if an older schema made it NOT NULL
    const [txCol] = await db.query(
      `SELECT IS_NULLABLE FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_transactions' AND COLUMN_NAME = 'game_id'`
    );
    if (txCol.length && txCol[0].IS_NULLABLE === 'NO') {
      await db.query('ALTER TABLE credit_transactions MODIFY game_id INT NULL');
    }

    await migrateColumn('credit_transactions', 'source',
      "ENUM('game','ad','streak','achievement','challenge','welcome','other') DEFAULT 'game'");

    // Widen source to include 'shop' (in-game purchases via game_shop_items) —
    // migrateColumn only adds missing columns, so an existing enum needs its
    // own explicit MODIFY, guarded so re-runs on an already-widened column are no-ops.
    // Appended at the end (not inserted before 'other') so MySQL can do this as a
    // fast in-place metadata change instead of a full table rebuild — enum
    // ordering isn't relied on anywhere for this column.
    const [sourceCol] = await db.query(
      `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_transactions' AND COLUMN_NAME = 'source'`
    );
    if (sourceCol.length && !sourceCol[0].COLUMN_TYPE.includes("'shop'")) {
      await db.query(
        `ALTER TABLE credit_transactions MODIFY source
         ENUM('game','ad','streak','achievement','challenge','welcome','other','shop') DEFAULT 'game'`
      );
    }

    // ── daily_picks ───────────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS daily_picks (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        game_id    INT NOT NULL,
        pick_date  DATE NOT NULL UNIQUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      )
    `);

    // ── achievements ──────────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS achievements (
        id             INT PRIMARY KEY AUTO_INCREMENT,
        key_name       VARCHAR(80)  NOT NULL UNIQUE,
        name           VARCHAR(120) NOT NULL,
        description    TEXT,
        xp_reward      INT DEFAULT 0,
        credits_reward INT DEFAULT 0,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await db.query(`
      INSERT IGNORE INTO achievements (key_name, name, description, xp_reward, credits_reward) VALUES
      ('first_game',      'Into the Mist',      'Play your first game',                   100, 50),
      ('games_5',         'Getting Warm',        'Play 5 different games',                 150, 75),
      ('games_25',        'Mist Walker',         'Play 25 games',                          300, 150),
      ('streak_3',        'On a Roll',           'Maintain a 3-day login streak',          100, 50),
      ('streak_7',        'Week of Mist',        'Maintain a 7-day login streak',          250, 150),
      ('streak_30',       'Mist Devotee',        'Maintain a 30-day login streak',         500, 500),
      ('first_premium',   'Premium Taste',       'Play a premium game for the first time', 200, 100),
      ('daily_pick',      'Today''s Pick',       'Play the daily free game',               50,  25),
      ('challenge_first', 'Challenge Accepted',  'Complete your first daily challenge',    100, 50),
      ('challenge_7',     'Challenger',          'Complete 7 daily challenges',            300, 200),
      ('email_verified',  'The Activist',        'Link and verify your email address',     500, 300)
    `);

    // ── user_email_otps (profile email verification) ─────────────────────────
    // One active OTP per user; resend overwrites. Codes stored as SHA-256.
    await db.query(`
      CREATE TABLE IF NOT EXISTS user_email_otps (
        user_id      INT PRIMARY KEY,
        email        VARCHAR(255) NOT NULL,
        code_hash    CHAR(64)     NOT NULL,
        attempts     INT          DEFAULT 0,
        expires_at   DATETIME     NOT NULL,
        last_sent_at DATETIME     NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS user_achievements (
        user_id        INT NOT NULL,
        achievement_id INT NOT NULL,
        earned_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, achievement_id),
        FOREIGN KEY (user_id)        REFERENCES users(id)        ON DELETE CASCADE,
        FOREIGN KEY (achievement_id) REFERENCES achievements(id) ON DELETE CASCADE
      )
    `);

    // ── daily_challenges ──────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS daily_challenges (
        id                INT PRIMARY KEY AUTO_INCREMENT,
        challenge_date    DATE         NOT NULL UNIQUE,
        description       VARCHAR(255) NOT NULL,
        requirement_type  ENUM('play_count','play_mini','play_premium') NOT NULL,
        requirement_value INT          DEFAULT 1,
        credits_reward    INT          DEFAULT 150,
        xp_reward         INT          DEFAULT 75,
        created_at        TIMESTAMP    DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS user_challenge_completions (
        user_id      INT NOT NULL,
        challenge_id INT NOT NULL,
        completed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, challenge_id),
        FOREIGN KEY (user_id)      REFERENCES users(id)            ON DELETE CASCADE,
        FOREIGN KEY (challenge_id) REFERENCES daily_challenges(id) ON DELETE CASCADE
      )
    `);

    // ── developers ────────────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developers (
        id            INT PRIMARY KEY AUTO_INCREMENT,
        name          VARCHAR(120) NOT NULL,
        email         VARCHAR(255) NOT NULL UNIQUE,
        phone         VARCHAR(30)  DEFAULT NULL,
        country       VARCHAR(100) NOT NULL,
        studio_name   VARCHAR(150) NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        is_active     TINYINT(1)   DEFAULT 1,
        ban_reason    TEXT         DEFAULT NULL,
        banned_at     DATETIME     DEFAULT NULL,
        banned_by     INT          DEFAULT NULL,
        last_login    DATETIME     DEFAULT NULL,
        created_at    TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (banned_by) REFERENCES admins(id) ON DELETE SET NULL
      )
    `);

    // ── developer_submissions ─────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_submissions (
        id               INT PRIMARY KEY AUTO_INCREMENT,
        developer_id     INT NOT NULL,
        title            VARCHAR(200) NOT NULL,
        slug             VARCHAR(200) NOT NULL UNIQUE,
        description      TEXT NOT NULL,
        genre            VARCHAR(80)  NOT NULL,
        orientation      ENUM('portrait','landscape') DEFAULT 'landscape',
        version          VARCHAR(20)  DEFAULT '1.0',
        zip_r2_key       VARCHAR(600) NOT NULL,
        zip_size         BIGINT       NOT NULL,
        thumbnail_url    VARCHAR(600) DEFAULT NULL,
        status           ENUM('pending','under_review','approved','rejected') DEFAULT 'pending',
        rejection_reason TEXT         DEFAULT NULL,
        reviewed_by      INT          DEFAULT NULL,
        reviewed_at      DATETIME     DEFAULT NULL,
        game_id          INT          DEFAULT NULL,
        created_at       TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at       TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (developer_id) REFERENCES developers(id) ON DELETE CASCADE,
        FOREIGN KEY (reviewed_by)  REFERENCES admins(id)     ON DELETE SET NULL,
        FOREIGN KEY (game_id)      REFERENCES games(id)      ON DELETE SET NULL
      )
    `);

    // ── developer_submissions: add preview_play_url column ───────────────────
    await migrateColumn('developer_submissions', 'preview_play_url', 'VARCHAR(600) DEFAULT NULL AFTER zip_size');

    // ── developer_submissions: expand status ENUM to include 'draft' ─────────
    const [subStatusCol] = await db.query(
      `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'developer_submissions' AND COLUMN_NAME = 'status'`
    );
    if (subStatusCol.length && !subStatusCol[0].COLUMN_TYPE.includes('draft')) {
      await db.query(
        `ALTER TABLE developer_submissions
         MODIFY COLUMN status ENUM('draft','pending','under_review','approved','rejected') DEFAULT 'draft'`
      );
    }

    // ── Store Listing: the metadata a developer supplies AFTER review ────────
    // Review decides whether a build ships; the listing decides how it looks in
    // the store. Splitting them means art work only happens on games we have
    // already decided to publish, and the catalog stops waiting on an admin to
    // draw four images per title. 'listing_pending' is the state between the
    // two: the build passed, the shop window is still empty.
    if (subStatusCol.length && !subStatusCol[0].COLUMN_TYPE.includes('listing_pending')) {
      await db.query(
        `ALTER TABLE developer_submissions
         MODIFY COLUMN status
         ENUM('draft','pending','under_review','listing_pending','approved','rejected')
         DEFAULT 'draft'`
      );
    }

    // Gate 1 — collected on the submit form, because they decide whether we
    // review the build at all. Nullable: submissions predating this are valid.
    await migrateColumn('developer_submissions', 'controls',           'TEXT DEFAULT NULL AFTER description');
    await migrateColumn('developer_submissions', 'content_rating',     "ENUM('everyone','teen','mature') DEFAULT NULL AFTER controls");
    await migrateColumn('developer_submissions', 'has_ads',            'TINYINT(1) NOT NULL DEFAULT 0 AFTER content_rating');
    await migrateColumn('developer_submissions', 'has_iap',            'TINYINT(1) NOT NULL DEFAULT 0 AFTER has_ads');
    await migrateColumn('developer_submissions', 'has_external_links', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER has_iap');
    await migrateColumn('developer_submissions', 'requires_internet',  'TINYINT(1) NOT NULL DEFAULT 0 AFTER has_external_links');
    // The IP warranty. Until developers uploaded art we authored every asset
    // ourselves, so ownership was never in question; from here it is.
    await migrateColumn('developer_submissions', 'rights_confirmed',    'TINYINT(1) NOT NULL DEFAULT 0 AFTER requires_internet');
    await migrateColumn('developer_submissions', 'rights_confirmed_at', 'DATETIME DEFAULT NULL AFTER rights_confirmed');

    // Optional art-direction reference, offered on the submit form. Purely
    // material for the review team — it is never published and never becomes
    // the store listing's icon. A developer who cares how their game is
    // presented can say so up front instead of hoping we guess right.
    await migrateColumn('developer_submissions', 'reference_image_url', 'VARCHAR(600) DEFAULT NULL AFTER rights_confirmed_at');
    await migrateColumn('developer_submissions', 'reference_video_url', 'VARCHAR(500) DEFAULT NULL AFTER reference_image_url');

    // Gate 2 — the store listing itself. `thumbnail_url` already existed here
    // unused; it is now the square icon. banner_url feeds secondary_thumbnail.
    // promotional_thumbnail is deliberately absent: featured art stays ours.
    await migrateColumn('developer_submissions', 'short_description',    'VARCHAR(200) DEFAULT NULL AFTER description');
    await migrateColumn('developer_submissions', 'banner_url',           'VARCHAR(600) DEFAULT NULL AFTER thumbnail_url');
    await migrateColumn('developer_submissions', 'trailer_url',          'VARCHAR(500) DEFAULT NULL AFTER banner_url');
    await migrateColumn('developer_submissions', 'listing_tags',         'VARCHAR(300) DEFAULT NULL AFTER trailer_url');
    await migrateColumn('developer_submissions', 'listing_submitted_at', 'DATETIME DEFAULT NULL AFTER listing_tags');

    // Listing screenshots live here, not in game_screenshots, until the
    // developer submits the listing — a half-filled listing must never leak
    // onto a public game page.
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_submission_screenshots (
        id            INT PRIMARY KEY AUTO_INCREMENT,
        submission_id INT          NOT NULL,
        image_url     VARCHAR(600) NOT NULL,
        position      INT          NOT NULL DEFAULT 0,
        created_at    TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        KEY idx_submission_position (submission_id, position),
        FOREIGN KEY (submission_id) REFERENCES developer_submissions(id) ON DELETE CASCADE
      )
    `);

    // Screenshots have no title to slug, so they carry a random public_id
    // instead — it is what the delete form posts to, keeping primary keys out
    // of portal URLs entirely.
    await migrateColumn('developer_submission_screenshots', 'public_id', 'CHAR(16) DEFAULT NULL AFTER submission_id');
    const [shotsMissingPublicId] = await db.query(
      'SELECT id FROM developer_submission_screenshots WHERE public_id IS NULL OR public_id = \'\''
    );
    for (const row of shotsMissingPublicId) {
      await db.query('UPDATE developer_submission_screenshots SET public_id = ? WHERE id = ?',
        [require('crypto').randomBytes(8).toString('hex'), row.id]);
    }
    if (shotsMissingPublicId.length) {
      console.log(`   ↳ backfilled public_id on ${shotsMissingPublicId.length} listing screenshot(s)`);
    }
    await migrateIndex('developer_submission_screenshots', 'uniq_shot_public_id',
      'ADD UNIQUE KEY uniq_shot_public_id (public_id)');

    // Submissions approved before the two-gate split have no listing of their
    // own, but their game already carries artwork an admin made. Seed the
    // listing from that game once, so the developer opens an accurate listing
    // rather than an empty one — and so submitting it can't blank live art.
    const [seedTargets] = await db.query(
      `SELECT s.id, s.game_id, g.thumbnail_url, g.secondary_thumbnail,
              g.short_description, g.controls
       FROM developer_submissions s
       JOIN games g ON s.game_id = g.id
       WHERE s.status = 'approved'
         AND s.listing_submitted_at IS NULL
         AND s.thumbnail_url IS NULL
         -- Only seed from a game that actually has art. Without this the seed
         -- would write NULL back over its own guard and re-run every boot, and
         -- an approved game with no artwork genuinely does still owe a listing.
         AND g.thumbnail_url IS NOT NULL`
    );
    for (const row of seedTargets) {
      await db.query(
        `UPDATE developer_submissions
         SET thumbnail_url     = ?,
             banner_url        = ?,
             short_description = COALESCE(short_description, ?),
             controls          = COALESCE(controls, ?),
             listing_tags      = COALESCE(listing_tags, (
               SELECT GROUP_CONCAT(t.name ORDER BY t.name SEPARATOR ', ')
               FROM game_tags gt JOIN tags t ON gt.tag_id = t.id
               WHERE gt.game_id = ?
             )),
             listing_submitted_at = NOW()
         WHERE id = ?`,
        [row.thumbnail_url, row.secondary_thumbnail, row.short_description,
         row.controls, row.game_id, row.id]
      );
      const [shots] = await db.query(
        'SELECT image_url FROM game_screenshots WHERE game_id = ? ORDER BY id ASC',
        [row.game_id]
      );
      if (shots.length) {
        await db.query(
          'INSERT INTO developer_submission_screenshots (submission_id, image_url, position) VALUES ?',
          [shots.map((sh, i) => [row.id, sh.image_url, i])]
        );
      }
    }
    if (seedTargets.length) {
      console.log(`   ↳ seeded ${seedTargets.length} store listing(s) from existing games`);
    }

    // ── developers.bio / avatar_url ───────────────────────────────────────────
    await migrateColumn('developers', 'bio',        'TEXT DEFAULT NULL');
    await migrateColumn('developers', 'avatar_url', 'VARCHAR(500) DEFAULT NULL');

    // ── developer_notes ───────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_notes (
        id           INT PRIMARY KEY AUTO_INCREMENT,
        developer_id INT NOT NULL,
        title        VARCHAR(255) NOT NULL,
        description  VARCHAR(500) DEFAULT NULL,
        content      MEDIUMTEXT   DEFAULT NULL,
        is_shared    TINYINT(1)   DEFAULT 0,
        created_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (developer_id) REFERENCES developers(id) ON DELETE CASCADE
      )
    `);

    // ── developer_projects ────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_projects (
        id           INT PRIMARY KEY AUTO_INCREMENT,
        developer_id INT NOT NULL,
        name         VARCHAR(200) NOT NULL,
        description  TEXT         DEFAULT NULL,
        status       ENUM('active','on_track','at_risk','completed') DEFAULT 'active',
        deadline     DATE         DEFAULT NULL,
        created_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (developer_id) REFERENCES developers(id) ON DELETE CASCADE
      )
    `);

    // ── developer_project_tasks ───────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_project_tasks (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        project_id INT NOT NULL,
        title      VARCHAR(300) NOT NULL,
        is_done    TINYINT(1)   DEFAULT 0,
        created_at TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (project_id) REFERENCES developer_projects(id) ON DELETE CASCADE
      )
    `);

    // ── Expand developer_project_tasks with Kanban fields ─────────────────────
    await migrateColumn('developer_project_tasks', 'description', 'TEXT DEFAULT NULL');
    await migrateColumn('developer_project_tasks', 'status',
      "ENUM('todo','in_progress','in_review','done') DEFAULT 'todo'");
    await migrateColumn('developer_project_tasks', 'priority',
      "ENUM('low','medium','high','critical') DEFAULT 'medium'");
    await migrateColumn('developer_project_tasks', 'due_date', 'DATE DEFAULT NULL');
    await migrateColumn('developer_project_tasks', 'labels',   'VARCHAR(500) DEFAULT NULL');
    await migrateColumn('developer_project_tasks', 'position', 'INT DEFAULT 0');
    await migrateColumn('developer_project_tasks', 'updated_at',
      'TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
    // Carry forward legacy done tasks
    await db.query(
      `UPDATE developer_project_tasks SET status = 'done' WHERE is_done = 1 AND status = 'todo'`
    );

    // ── developer_task_comments ───────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_task_comments (
        id           INT PRIMARY KEY AUTO_INCREMENT,
        task_id      INT NOT NULL,
        developer_id INT NOT NULL,
        content      TEXT      NOT NULL,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (task_id)      REFERENCES developer_project_tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (developer_id) REFERENCES developers(id)              ON DELETE CASCADE
      )
    `);

    // ── developer_project_docs ────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_project_docs (
        id           INT PRIMARY KEY AUTO_INCREMENT,
        project_id   INT          NOT NULL,
        developer_id INT          NOT NULL,
        title        VARCHAR(300) NOT NULL,
        doc_type     ENUM('rich_text','html','upload') NOT NULL,
        content      LONGTEXT     DEFAULT NULL,
        file_url     VARCHAR(500) DEFAULT NULL,
        file_name    VARCHAR(300) DEFAULT NULL,
        file_size    INT          DEFAULT NULL,
        mime_type    VARCHAR(100) DEFAULT NULL,
        is_pinned    TINYINT(1)   DEFAULT 0,
        created_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (project_id)   REFERENCES developer_projects(id) ON DELETE CASCADE,
        FOREIGN KEY (developer_id) REFERENCES developers(id)         ON DELETE CASCADE
      )
    `);

    // ── developer_storyboards ─────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_storyboards (
        id           INT PRIMARY KEY AUTO_INCREMENT,
        project_id   INT          NOT NULL,
        developer_id INT          NOT NULL,
        title        VARCHAR(300) NOT NULL,
        position     INT          DEFAULT 0,
        created_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (project_id)   REFERENCES developer_projects(id) ON DELETE CASCADE,
        FOREIGN KEY (developer_id) REFERENCES developers(id)         ON DELETE CASCADE
      )
    `);

    // ── developer_storyboard_frames ───────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_storyboard_frames (
        id            INT PRIMARY KEY AUTO_INCREMENT,
        storyboard_id INT          NOT NULL,
        title         VARCHAR(300) DEFAULT NULL,
        description   TEXT         DEFAULT NULL,
        image_url     VARCHAR(500) DEFAULT NULL,
        thumb_url     VARCHAR(500) DEFAULT NULL,
        bg_color      VARCHAR(20)  DEFAULT '#ffffff',
        position      INT          DEFAULT 0,
        created_at    TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at    TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (storyboard_id) REFERENCES developer_storyboards(id) ON DELETE CASCADE
      )
    `);

    // ── push_tokens ───────────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS push_tokens (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        user_id    INT NOT NULL,
        fcm_token  VARCHAR(500) NOT NULL,
        device_id  VARCHAR(200) DEFAULT NULL,
        platform   VARCHAR(20)  DEFAULT NULL,
        created_at TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY unique_user_token (user_id, fcm_token),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    // ── notifications ─────────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id               INT PRIMARY KEY AUTO_INCREMENT,
        type             ENUM('new_game','custom') DEFAULT 'custom',
        title            VARCHAR(255) NOT NULL,
        body             TEXT         NOT NULL,
        image_url        VARCHAR(500) DEFAULT NULL,
        data_json        TEXT         DEFAULT NULL,
        game_id          INT          DEFAULT NULL,
        sent_by          INT          DEFAULT NULL,
        total_recipients INT          DEFAULT 0,
        sent_at          TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE SET NULL,
        FOREIGN KEY (sent_by) REFERENCES admins(id) ON DELETE SET NULL
      )
    `);

    // ── user_notification_reads ───────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS user_notification_reads (
        user_id         INT NOT NULL,
        notification_id INT NOT NULL,
        read_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, notification_id),
        FOREIGN KEY (user_id)         REFERENCES users(id)         ON DELETE CASCADE,
        FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE
      )
    `);

    // ── developer_email_verifications ─────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_email_verifications (
        id          INT PRIMARY KEY AUTO_INCREMENT,
        email       VARCHAR(255) NOT NULL,
        code        VARCHAR(6)   NOT NULL,
        form_data   TEXT         NOT NULL,
        expires_at  DATETIME     NOT NULL,
        created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_email (email)
      )
    `);

    // ── developer_password_resets ─────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_password_resets (
        id          INT PRIMARY KEY AUTO_INCREMENT,
        email       VARCHAR(255) NOT NULL,
        code        VARCHAR(6)   NOT NULL,
        attempts    INT          NOT NULL DEFAULT 0,
        expires_at  DATETIME     NOT NULL,
        created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_email (email)
      )
    `);

    // ── developer_notes: share_status ─────────────────────────────────────────
    await migrateColumn(
      'developer_notes', 'share_status',
      "ENUM('private','pending_review','approved','rejected') DEFAULT 'private'"
    );
    await migrateColumn('developer_notes', 'share_reviewed_by',      'INT DEFAULT NULL');
    await migrateColumn('developer_notes', 'share_reviewed_at',      'DATETIME DEFAULT NULL');
    await migrateColumn('developer_notes', 'share_rejection_reason', 'TEXT DEFAULT NULL');

    // Sync existing is_shared=1 rows that predate share_status
    await db.query(
      `UPDATE developer_notes SET share_status = 'approved'
       WHERE is_shared = 1 AND share_status = 'private'`
    );

    // ── users: Google Play Games Services durable identity anchor ──────────────
    // A user's PGS player ID survives cache-clears/reinstalls, so identity (and
    // credits) can be recovered instead of spawning a fresh anonymous account.
    await migrateColumn('users', 'gpgs_player_id', 'VARCHAR(255) DEFAULT NULL AFTER email');
    const [gpgsIdx] = await db.query(
      `SELECT COUNT(*) AS c FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
         AND INDEX_NAME = 'uniq_gpgs_player_id'`
    );
    if (gpgsIdx[0].c === 0) {
      try {
        await db.query('ALTER TABLE users ADD UNIQUE INDEX uniq_gpgs_player_id (gpgs_player_id)');
      } catch (e) { console.warn('  ⚠️  gpgs unique index skipped:', e.message); }
    }

    // ── users: Apple Game Center durable identity anchor (iOS counterpart of
    // gpgs_player_id). Holds the teamPlayerID, stable across reinstalls. ──────
    await migrateColumn('users', 'gamecenter_player_id', 'VARCHAR(255) DEFAULT NULL AFTER gpgs_player_id');
    const [gcIdx] = await db.query(
      `SELECT COUNT(*) AS c FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
         AND INDEX_NAME = 'uniq_gamecenter_player_id'`
    );
    if (gcIdx[0].c === 0) {
      try {
        await db.query('ALTER TABLE users ADD UNIQUE INDEX uniq_gamecenter_player_id (gamecenter_player_id)');
      } catch (e) { console.warn('  ⚠️  gamecenter unique index skipped:', e.message); }
    }

    // ── users: push notification switches (utils/notificationPrefs.js), on
    // by default so existing players keep getting everything. ────────────────
    await migrateColumn('users', 'notify_following_playing', 'TINYINT(1) NOT NULL DEFAULT 1');
    await migrateColumn('users', 'notify_new_follower',      'TINYINT(1) NOT NULL DEFAULT 1');
    await migrateColumn('users', 'notify_new_game',          'TINYINT(1) NOT NULL DEFAULT 1');

    // ── game_ratings: one star rating (1–5) per user per game. The app prompts
    // after repeat launches; games.rating is now computed as AVG() over these. ──
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_ratings (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        game_id    INT NOT NULL,
        user_id    INT NOT NULL,
        rating     TINYINT UNSIGNED NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_game_user (game_id, user_id),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    // ── web_link_sessions: QR pairing so the web build can claim the phone's
    // PGS-anchored identity (device-authorization / "WhatsApp Web" pattern). ───
    await db.query(`
      CREATE TABLE IF NOT EXISTS web_link_sessions (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        code       VARCHAR(64) NOT NULL UNIQUE,
        status     ENUM('pending','approved','consumed') NOT NULL DEFAULT 'pending',
        user_id    INT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    // ── game_saves: one opaque cloud-save JSON blob per user per game, so
    // progress survives local storage loss (cache clear, reinstall, etc.). ──
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_saves (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        user_id    INT NOT NULL,
        game_id    INT NOT NULL,
        save_data  LONGTEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_user_game (user_id, game_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      )
    `);

    // ── game_xp_events: per-game catalog of what an in-game event is worth.
    // The game only ever reports the event_key — never an amount — so the
    // server (via this table) is the sole authority on XP values. ──────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_xp_events (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        game_id    INT NOT NULL,
        event_key  VARCHAR(80)  NOT NULL,
        name       VARCHAR(120) NOT NULL,
        xp_reward  INT NOT NULL DEFAULT 0,
        is_active  TINYINT(1) NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_game_event (game_id, event_key),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      )
    `);

    // ── game_xp_event_completions: one row per (user, game, event) the
    // player has ever triggered — a reached/not-reached flag, same pattern
    // as game_funnel_progress. reportEvent stays repeatable (xp keeps
    // accruing each fire), but "completed" here is first-time-only: firing
    // an event again is a harmless no-op against the unique key. Keyed on
    // event_key (not event_id) so it reads directly off what reportEvent
    // already has in hand; the composite FK rides game_xp_events' own
    // (game_id, event_key) unique key, so deleting a task from the admin
    // panel cascades and cleans up its stray completion rows too. ──────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_xp_event_completions (
        id           INT PRIMARY KEY AUTO_INCREMENT,
        user_id      INT NOT NULL,
        game_id      INT NOT NULL,
        event_key    VARCHAR(80) NOT NULL,
        completed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_user_game_event (user_id, game_id, event_key),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (game_id, event_key) REFERENCES game_xp_events(game_id, event_key) ON DELETE CASCADE
      )
    `);

    // ── game_shop_items: per-game catalog of in-game purchases. The game
    // only ever sends the item_key — never a price — so the server (via this
    // table) is the sole authority on cost, same reasoning as game_xp_events. ─
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_shop_items (
        id            INT PRIMARY KEY AUTO_INCREMENT,
        game_id       INT NOT NULL,
        item_key      VARCHAR(80)  NOT NULL,
        name          VARCHAR(120) NOT NULL,
        price_credits INT NOT NULL DEFAULT 0,
        is_active     TINYINT(1) NOT NULL DEFAULT 1,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_game_item (game_id, item_key),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      )
    `);

    // ── game_xp: running per-user, per-game XP total, ranked for that game's
    // leaderboard. Kept in sync with the global users.xp total (grantXp) on
    // every award — game_xp is the "which game" breakdown of the same XP. ──
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_xp (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        user_id    INT NOT NULL,
        game_id    INT NOT NULL,
        xp         INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_user_game (user_id, game_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      )
    `);

    // ── game_funnel_events: per-game ordered milestones for drop-off
    // analytics (e.g. opened-game -> started-tutorial -> finished-tutorial).
    // step_order controls left-to-right position in the funnel chart. ──────
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_funnel_events (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        game_id    INT NOT NULL,
        event_key  VARCHAR(80)  NOT NULL,
        name       VARCHAR(120) NOT NULL,
        step_order INT NOT NULL DEFAULT 0,
        is_active  TINYINT(1) NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_game_event (game_id, event_key),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      )
    `);

    // ── game_funnel_progress: one row per (user, milestone) ever reached —
    // a reached/not-reached flag, not an accumulating value like game_xp.
    // Repeat reports of the same milestone are harmless no-ops (unique key). ─
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_funnel_progress (
        id         INT PRIMARY KEY AUTO_INCREMENT,
        user_id    INT NOT NULL,
        event_id   INT NOT NULL,
        reached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_user_event (user_id, event_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (event_id) REFERENCES game_funnel_events(id) ON DELETE CASCADE
      )
    `);

    // ── demo_feedback: structured playtest responses on in-development games ──
    // Keyed by demo_version as well as (game, user): a player who tested v0.3
    // is asked again on v0.4, and the two answers stay separately comparable.
    // Re-submitting the SAME version upserts (see uniq_game_user_version), so
    // the reward can only ever be granted once per version.
    await db.query(`
      CREATE TABLE IF NOT EXISTS demo_feedback (
        id              INT PRIMARY KEY AUTO_INCREMENT,
        game_id         INT NOT NULL,
        user_id         INT NOT NULL,
        demo_version    VARCHAR(20)  NOT NULL DEFAULT '0.1.0',
        overall         TINYINT      NOT NULL,
        fun             TINYINT      DEFAULT NULL,
        difficulty      TINYINT      DEFAULT NULL,
        performance     TINYINT      DEFAULT NULL,
        liked           TEXT         DEFAULT NULL,
        frustration     TEXT         DEFAULT NULL,
        would_play      ENUM('yes','maybe','no') DEFAULT NULL,
        session_seconds INT          DEFAULT NULL,
        device          VARCHAR(40)  DEFAULT NULL,
        created_at      TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_game_user_version (game_id, user_id, demo_version),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    // ── scheduled_notifications: admin broadcasts queued for a future time ────
    // Kept apart from `notifications` (which the app lists to players) so a
    // queued message never shows in-app before it is actually sent. The
    // scheduler (utils/notificationScheduler.js) moves pending → sending → sent,
    // storing the resulting notifications.id.
    await db.query(`
      CREATE TABLE IF NOT EXISTS scheduled_notifications (
        id              INT PRIMARY KEY AUTO_INCREMENT,
        title           VARCHAR(255) NOT NULL,
        body            TEXT         NOT NULL,
        image_url       VARCHAR(500) DEFAULT NULL,
        scheduled_at    DATETIME     NOT NULL,
        status          ENUM('pending','sending','sent','failed','cancelled','missed') NOT NULL DEFAULT 'pending',
        notification_id INT          DEFAULT NULL,
        error           VARCHAR(500) DEFAULT NULL,
        created_by      INT          DEFAULT NULL,
        created_at      TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        processed_at    DATETIME     DEFAULT NULL,
        KEY idx_status_scheduled (status, scheduled_at)
      )
    `);

    // ── Developer social profiles: public /@handle pages ───────────────────────
    await migrateColumn('developers', 'handle',            'VARCHAR(30) DEFAULT NULL');
    await migrateColumn('developers', 'handle_changed_at', 'DATETIME DEFAULT NULL');
    await migrateColumn('developers', 'headline',          'VARCHAR(120) DEFAULT NULL');
    await migrateColumn('developers', 'website_url',       'VARCHAR(300) DEFAULT NULL');
    await migrateColumn('developers', 'header_url',        'VARCHAR(500) DEFAULT NULL');
    // The UNIQUE index is the real guarantee — two simultaneous claims of the
    // same handle can't both succeed, whatever the application checks say.
    await migrateIndex('developers', 'uniq_developer_handle', 'ADD UNIQUE INDEX uniq_developer_handle (handle)');

    // Handles a developer has moved away from: old /@links keep redirecting,
    // and nobody else can claim a handle someone just left.
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_handle_history (
        handle       VARCHAR(30) NOT NULL PRIMARY KEY,
        developer_id INT         NOT NULL,
        created_at   TIMESTAMP   DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (developer_id) REFERENCES developers(id) ON DELETE CASCADE
      )
    `);

    // Every developer gets a handle derived from their name; they can change it.
    const [unhandled] = await db.query('SELECT id, name, studio_name FROM developers WHERE handle IS NULL');
    if (unhandled.length) {
      const { generateUniqueHandle } = require('./handles');
      for (const d of unhandled) {
        try {
          const handle = await generateUniqueHandle(d.name, d.studio_name);
          await db.query('UPDATE developers SET handle = ? WHERE id = ? AND handle IS NULL', [handle, d.id]);
        } catch (e) { console.warn(`  ⚠️  handle backfill skipped for developer ${d.id}:`, e.message); }
      }
    }

    // Owner-controlled read-only sharing of a project (storyboards/tasks/docs)
    await migrateColumn('developer_projects', 'is_public', 'TINYINT(1) NOT NULL DEFAULT 0');

    // Which developer profile a catalog game is listed under. Backfilled once
    // from approved submissions; admins can reassign it on the game page.
    if (await migrateColumn('games', 'developer_id', 'INT DEFAULT NULL')) {
      try {
        await db.query(
          'ALTER TABLE games ADD CONSTRAINT fk_games_developer FOREIGN KEY (developer_id) REFERENCES developers(id) ON DELETE SET NULL'
        );
      } catch (e) { console.warn('  ⚠️  games.developer_id FK skipped:', e.message); }
      await db.query(
        `UPDATE games g JOIN developer_submissions s ON s.game_id = g.id
         SET g.developer_id = s.developer_id WHERE g.developer_id IS NULL`
      );
    }

    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_follows (
        follower_id  INT NOT NULL,
        following_id INT NOT NULL,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (follower_id, following_id),
        KEY idx_following (following_id, created_at),
        FOREIGN KEY (follower_id)  REFERENCES developers(id) ON DELETE CASCADE,
        FOREIGN KEY (following_id) REFERENCES developers(id) ON DELETE CASCADE
      )
    `);

    // Developer comments on public game pages. Plain text only — rendered
    // escaped, never as HTML.
    await db.query(`
      CREATE TABLE IF NOT EXISTS game_comments (
        id           INT PRIMARY KEY AUTO_INCREMENT,
        game_id      INT           NOT NULL,
        developer_id INT           NOT NULL,
        body         VARCHAR(1000) NOT NULL,
        created_at   TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        KEY idx_game_created (game_id, created_at),
        FOREIGN KEY (game_id)      REFERENCES games(id)      ON DELETE CASCADE,
        FOREIGN KEY (developer_id) REFERENCES developers(id) ON DELETE CASCADE
      )
    `);

    // External Portfolio: games a developer shipped outside Play Mist (Steam,
    // mobile stores, itch.io…). Video is stored as provider + id only — never
    // as pasted embed markup (utils/portfolio.js builds the player URL).
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_portfolio_items (
        id             INT PRIMARY KEY AUTO_INCREMENT,
        developer_id   INT           NOT NULL,
        title          VARCHAR(150)  NOT NULL,
        description    TEXT          NOT NULL,
        image_url      VARCHAR(500)  NOT NULL,
        video_provider ENUM('youtube','vimeo') DEFAULT NULL,
        video_id       VARCHAR(20)   DEFAULT NULL,
        play_store_url VARCHAR(500)  DEFAULT NULL,
        app_store_url  VARCHAR(500)  DEFAULT NULL,
        steam_url      VARCHAR(500)  DEFAULT NULL,
        itch_url       VARCHAR(500)  DEFAULT NULL,
        drive_url      VARCHAR(500)  DEFAULT NULL,
        position       INT           NOT NULL DEFAULT 0,
        created_at     TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        updated_at     TIMESTAMP     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_developer_position (developer_id, position),
        FOREIGN KEY (developer_id) REFERENCES developers(id) ON DELETE CASCADE
      )
    `);

    // ── Game Builder: template catalogue + per-project workspaces ────────────
    // Admins group template ZIPs under a category (2D, 3D…); a developer picks
    // one for a project and it is extracted into a private workspace folder on
    // disk. The zip itself lives in R2 (`builder-templates/…`) so a rebuilt VPS
    // does not lose the catalogue.
    await db.query(`
      CREATE TABLE IF NOT EXISTS builder_template_categories (
        id          INT PRIMARY KEY AUTO_INCREMENT,
        name        VARCHAR(100)  NOT NULL,
        slug        VARCHAR(120)  NOT NULL,
        description VARCHAR(300)  DEFAULT NULL,
        position    INT           NOT NULL DEFAULT 0,
        is_active   TINYINT(1)    NOT NULL DEFAULT 1,
        created_at  TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        updated_at  TIMESTAMP     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_builder_category_slug (slug)
      )
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS builder_templates (
        id          INT PRIMARY KEY AUTO_INCREMENT,
        category_id INT           NOT NULL,
        name        VARCHAR(200)  NOT NULL,
        slug        VARCHAR(220)  NOT NULL,
        description VARCHAR(500)  DEFAULT NULL,
        r2_key      VARCHAR(500)  NOT NULL,
        file_count  INT           NOT NULL DEFAULT 0,
        size_bytes  BIGINT        NOT NULL DEFAULT 0,
        use_count   INT           NOT NULL DEFAULT 0,
        is_active   TINYINT(1)    NOT NULL DEFAULT 1,
        created_at  TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        updated_at  TIMESTAMP     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_builder_template_slug (category_id, slug),
        KEY idx_builder_template_active (is_active),
        FOREIGN KEY (category_id) REFERENCES builder_template_categories(id) ON DELETE CASCADE
      )
    `);

    // One workspace per project. `template_name` is a snapshot rather than a
    // join: an admin retiring a template must not blank out the label shown to
    // a developer who is already building on it, and ON DELETE SET NULL on
    // template_id keeps the workspace itself alive.
    await db.query(`
      CREATE TABLE IF NOT EXISTS developer_builder_workspaces (
        id            INT PRIMARY KEY AUTO_INCREMENT,
        project_id    INT           NOT NULL,
        developer_id  INT           NOT NULL,
        template_id   INT           DEFAULT NULL,
        template_name VARCHAR(200)  DEFAULT NULL,
        rel_path      VARCHAR(300)  NOT NULL,
        last_opened_at TIMESTAMP    NULL DEFAULT NULL,
        created_at    TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        updated_at    TIMESTAMP     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_builder_workspace_project (project_id),
        KEY idx_builder_workspace_developer (developer_id),
        FOREIGN KEY (project_id)   REFERENCES developer_projects(id) ON DELETE CASCADE,
        FOREIGN KEY (developer_id) REFERENCES developers(id)         ON DELETE CASCADE,
        FOREIGN KEY (template_id)  REFERENCES builder_templates(id)  ON DELETE SET NULL
      )
    `);

    // ── URL slugs for developer-owned records ────────────────────────────────
    // Public pages address portfolio items, projects and docs by slug so no
    // database id appears in a shareable URL. Existing rows are backfilled
    // from their title; the resolvers still accept the old numeric id and
    // redirect, so links already in the wild keep working.
    await migrateColumn('developer_portfolio_items', 'slug', 'VARCHAR(200) DEFAULT NULL AFTER title');
    await migrateColumn('developer_projects',        'slug', 'VARCHAR(200) DEFAULT NULL AFTER name');
    await migrateColumn('developer_project_docs',    'slug', 'VARCHAR(200) DEFAULT NULL AFTER title');

    await backfillSlugs('developer_portfolio_items', 'title', 'developer_id');
    await backfillSlugs('developer_projects',        'name',  'developer_id');
    await backfillSlugs('developer_project_docs',    'title', 'project_id');

    await migrateIndex('developer_portfolio_items', 'uniq_portfolio_slug',
      'ADD UNIQUE KEY uniq_portfolio_slug (developer_id, slug)');
    await migrateIndex('developer_projects', 'uniq_project_slug',
      'ADD UNIQUE KEY uniq_project_slug (developer_id, slug)');
    await migrateIndex('developer_project_docs', 'uniq_doc_slug',
      'ADD UNIQUE KEY uniq_doc_slug (project_id, slug)');

    // ── Stop the games table inventing its own data ──────────────────────────
    // `plays`, `rating`, `size` and `studio` are legacy hand-entered varchars,
    // and their column DEFAULTS were the literals '1.2M', '4.8', '24MB' and
    // 'Tiny Bear'. Every game inserted without explicit values therefore
    // claimed 1.2 million plays and 4.8 stars from the moment it was created,
    // and the public site read those columns straight onto the page. The site
    // and the API now compute all of it from analytics_games, game_ratings and
    // size_bytes, so the only job left here is to stop future rows being born
    // with a made-up number in them.
    //
    // The column TYPE is read back and reused rather than restated: writing a
    // literal MODIFY here risks narrowing a column that differs between
    // environments — a hardcoded VARCHAR(120) would silently truncate the
    // varchar(200) studio names that are live in production. Existing values
    // are left untouched; nothing reads them any more.
    for (const column of ['plays', 'rating', 'size', 'studio']) {
      const [[col]] = await db.query(
        `SELECT COLUMN_TYPE AS type, COLUMN_DEFAULT AS def, IS_NULLABLE AS nullable
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'games' AND COLUMN_NAME = ?`,
        [column]
      );
      if (!col || col.def === null || col.nullable !== 'YES') continue;
      await db.query(`ALTER TABLE games MODIFY \`${column}\` ${col.type} DEFAULT NULL`);
      console.log(`  ✅ games.${column} default '${col.def}' removed (was fabricating data)`);
    }

    // ── Studio app: sandbox test sessions (§5.8) ─────────────────────────────
    // A developer testing a build in the Studio app runs it through the *real*
    // player path — the same zip download, the same local server, the same
    // PlaymistBridge hitting the same /api/v1 endpoints. Fidelity comes from
    // there being no sandbox branch in that path at all: the test session is
    // backed by a real `games` row and a real `users` row, both flagged so
    // every catalogue, analytics and leaderboard query can exclude them.
    //
    // Containment (mirrors the coming-soon rule in §5.5): a sandbox game is
    // `is_active = 0`, which already keeps it out of every catalogue query,
    // the public site, the sitemap and the daily pick. is_sandbox is the
    // second lock, and what the admin panel filters on.
    await migrateColumn('games', 'is_sandbox', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER is_active');
    await migrateIndex('games', 'idx_games_sandbox', 'ADD KEY idx_games_sandbox (is_sandbox)');

    // A test player is a real account owned by a developer. It never signs in
    // from the player app (no device registers it), it is excluded from the
    // global XP leaderboard and DAU, and its credits are topped up on demand
    // from the Studio app rather than earned.
    await migrateColumn('users', 'is_test_account',    'TINYINT(1) NOT NULL DEFAULT 0');
    await migrateColumn('users', 'owner_developer_id', 'INT DEFAULT NULL');
    await migrateIndex('users', 'idx_users_test_owner',
      'ADD KEY idx_users_test_owner (owner_developer_id, is_test_account)');

    // One sandbox game per project — created lazily on the first test launch,
    // reused forever after, so saves/XP/purchases persist between test runs
    // exactly as they would for a player between sessions.
    await migrateColumn('developer_projects', 'sandbox_game_id', 'INT DEFAULT NULL');

    // Where a project's playable build comes from. 'editor' is the Game
    // Builder workspace (§5.7); 'upload' is a zip the developer exported from
    // a real engine — Godot, Unity, Construct — and uploaded from the Studio
    // app. Both end up as an extracted directory that the Test Lab serves and
    // a submission packs, so everything downstream is identical.
    await migrateColumn('developer_projects', 'build_source',
      "ENUM('editor','upload') NOT NULL DEFAULT 'editor' AFTER sandbox_game_id");
    await migrateColumn('developer_projects', 'upload_filename', 'VARCHAR(255) DEFAULT NULL AFTER build_source');
    await migrateColumn('developer_projects', 'upload_size',     'BIGINT DEFAULT NULL AFTER upload_filename');
    await migrateColumn('developer_projects', 'upload_files',    'INT DEFAULT NULL AFTER upload_size');
    await migrateColumn('developer_projects', 'uploaded_at',     'DATETIME DEFAULT NULL AFTER upload_files');

    // ── Test Lab: what the game's Playmist SDK calls actually did ─────────────
    // A test session runs the real SDK against the real endpoints, which is
    // what makes it faithful — and what made it opaque: a purchase leaves a
    // credit_transactions row, an XP event bumps a total, and a call with a
    // mistyped key is a 404 that leaves no trace anywhere. This is the trace.
    //
    // Written ONLY for sandbox games and test players (the check is an
    // in-memory set lookup, utils/sandboxRegistry.js), so real players' calls
    // never touch this table. `detail` is a small curated summary, never a
    // request body — a save blob can be megabytes and is the game's business.
    await db.query(`
      CREATE TABLE IF NOT EXISTS sandbox_sdk_calls (
        id         BIGINT PRIMARY KEY AUTO_INCREMENT,
        game_id    INT          NOT NULL,
        user_id    INT          NOT NULL,
        method     VARCHAR(40)  NOT NULL,
        sdk_key    VARCHAR(120) DEFAULT NULL,
        ok         TINYINT(1)   NOT NULL,
        status     SMALLINT     NOT NULL,
        detail     VARCHAR(500) DEFAULT NULL,
        created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
        KEY idx_sdk_calls_game (game_id, id),
        KEY idx_sdk_calls_key  (game_id, method, sdk_key),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    // getCredits() and getMultiplayerToken() carry no game id — they are
    // account calls. A test player belongs to one developer, so they are
    // attributed to whichever of that developer's sandbox games was launched
    // last, which is the game that made them.
    await migrateColumn('users', 'last_sandbox_game_id', 'INT DEFAULT NULL');
    await migrateIndex('developer_projects', 'idx_project_sandbox_game',
      'ADD KEY idx_project_sandbox_game (sandbox_game_id)');

    // ── In-app purchases (Google Play Energy packs) ───────────────────────────
    // One row per Play purchase token; token_hash is UNIQUE so a token can be
    // granted only once however often the app retries verify. The raw token
    // is kept for consume retries. energy / ad_free_days are what was granted,
    // so a refund takes back exactly that; refund_energy_taken is what the
    // player still had to take. user_id is SET NULL on account deletion so the
    // money trail survives. See controllers/api/iapApi.js, utils/iapRefunds.js.
    await db.query(`
      CREATE TABLE IF NOT EXISTS iap_purchases (
        id             INT PRIMARY KEY AUTO_INCREMENT,
        user_id        INT          NULL,
        platform       ENUM('android','ios') NOT NULL DEFAULT 'android',
        product_id     VARCHAR(100) NOT NULL,
        token_hash     CHAR(64)     NOT NULL,
        purchase_token TEXT         NOT NULL,
        order_id       VARCHAR(100) DEFAULT NULL,
        quantity       INT          NOT NULL DEFAULT 1,
        energy         INT          NOT NULL DEFAULT 0,
        ad_free_days   INT          NOT NULL DEFAULT 0,
        purchase_time  DATETIME     DEFAULT NULL,
        finished_at    DATETIME     DEFAULT NULL,
        refunded_at    DATETIME     DEFAULT NULL,
        refund_energy_taken INT     DEFAULT NULL,
        created_at     TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_iap_token (token_hash),
        KEY idx_iap_user (user_id),
        KEY idx_iap_order (order_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
      )
    `);
    // Ad-free time from the bigger Energy packs (utils/iapProducts.js adFreeDays).
    await migrateColumn('users', 'ads_free_until', 'DATETIME DEFAULT NULL');

    // Bought Energy is logged with source 'purchase', and Energy taken back
    // after a Play refund with 'refund' (appended, same reasoning as 'shop').
    const [sourceCol2] = await db.query(
      `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_transactions' AND COLUMN_NAME = 'source'`
    );
    if (sourceCol2.length && !sourceCol2[0].COLUMN_TYPE.includes("'refund'")) {
      await db.query(
        `ALTER TABLE credit_transactions MODIFY source
         ENUM('game','ad','streak','achievement','challenge','welcome','other','shop','purchase','refund') DEFAULT 'game'`
      );
    }

    // ── Indexes for the queries that otherwise scan a whole, growing table ────
    // (MySQL views would not help: they re-run their query on every read.)
    const addIndex = async (table, name, columns) => {
      const [[row]] = await db.query(
        `SELECT COUNT(*) AS c FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
        [table, name]
      );
      if (row.c === 0) await db.query(`ALTER TABLE ${table} ADD INDEX ${name} (${columns})`);
    };
    // Admin player list (newest first, registration date filter)
    await addIndex('users', 'idx_users_created', 'created_at');
    // Dashboard and analytics date ranges, and "already counted today?" on launch
    await addIndex('analytics_app',   'idx_app_date_user',   'event_date, user_id');
    await addIndex('analytics_app',   'idx_app_user_date',   'user_id, event_date');
    await addIndex('analytics_games', 'idx_plays_date_user', 'event_date, user_id');
    await addIndex('analytics_games', 'idx_plays_user_date', 'user_id, event_date');
    await addIndex('analytics_games', 'idx_plays_game_user_date', 'game_id, user_id, event_date');
    // A player's history and today's ad rewards
    await addIndex('credit_transactions', 'idx_credit_user_created', 'user_id, created_at');
    // Per-game leaderboard order and rank
    await addIndex('game_xp', 'idx_xp_leaderboard', 'game_id, xp, updated_at');

    console.log('✅ DB migrations complete');
  } catch (err) {
    console.error('❌ Migration error:', err.message);
  }
};
