/**
 * One-off: re-date analytics rows written with a UTC event_date.
 *
 * Until 2026-09-28, api/analyticsApi.js stored event_date from toISOString(),
 * the UTC calendar day. Anything logged between 00:00 and 05:29 IST therefore
 * sits on the previous day, which put night-time activity on the wrong bar of
 * every analytics chart. Each row also has created_at, set by MySQL on the
 * same clock as CURDATE(), so DATE(created_at) is the day the row belongs to.
 *
 *   node scripts/fix-analytics-dates.js           # dry run: report only
 *   node scripts/fix-analytics-dates.js --apply   # back up, then re-date
 *
 * Safe to run more than once: it only touches rows where event_date differs
 * from DATE(created_at), so a second run finds nothing. Every changed row's
 * old date is kept in analytics_event_date_backup; to undo:
 *
 *   UPDATE analytics_app a JOIN analytics_event_date_backup b
 *     ON b.tbl = 'analytics_app' AND b.row_id = a.id
 *   SET a.event_date = b.old_event_date;          -- same for analytics_games
 */
require('dotenv').config();
const db = require('../config/database');

const TABLES = ['analytics_app', 'analytics_games'];
const APPLY  = process.argv.includes('--apply');

async function report(table) {
  const [[r]] = await db.query(
    `SELECT COUNT(*) AS total,
            SUM(event_date <> DATE(created_at)) AS off,
            SUM(event_date = DATE(created_at) - INTERVAL 1 DAY) AS off_by_one_day,
            SUM(event_date <> DATE(created_at) AND event_time >= '05:30:00') AS unexpected
     FROM ${table}
     WHERE created_at IS NOT NULL`
  );
  return {
    total: Number(r.total) || 0,
    off: Number(r.off) || 0,
    offByOneDay: Number(r.off_by_one_day) || 0,
    // A row off for any reason other than the midnight-to-05:30 UTC skew.
    // Expected to be zero; if not, look before applying.
    unexpected: Number(r.unexpected) || 0,
  };
}

async function main() {
  const [[clock]] = await db.query(
    "SELECT @@session.time_zone AS tz, @@system_time_zone AS sys, DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS now"
  );
  console.log(`MySQL clock: ${clock.now} (session tz ${clock.tz}, system ${clock.sys})`);
  console.log(APPLY ? 'Mode: APPLY\n' : 'Mode: dry run (pass --apply to write)\n');

  for (const t of TABLES) {
    const r = await report(t);
    console.log(`${t}: ${r.total} rows, ${r.off} on the wrong day ` +
                `(${r.offByOneDay} exactly one day early, ${r.unexpected} unexpected)`);
  }

  if (!APPLY) { process.exit(0); }

  const conn = await db.getConnection();
  try {
    await conn.query(
      `CREATE TABLE IF NOT EXISTS analytics_event_date_backup (
         tbl            VARCHAR(32) NOT NULL,
         row_id         INT         NOT NULL,
         old_event_date DATE        NOT NULL,
         fixed_at       TIMESTAMP   DEFAULT CURRENT_TIMESTAMP,
         PRIMARY KEY (tbl, row_id)
       )`
    );

    await conn.beginTransaction();
    for (const t of TABLES) {
      // INSERT IGNORE keeps the first-ever original date if a row were
      // somehow re-dated twice.
      await conn.query(
        `INSERT IGNORE INTO analytics_event_date_backup (tbl, row_id, old_event_date)
         SELECT ?, id, event_date FROM ${t}
         WHERE created_at IS NOT NULL AND event_date <> DATE(created_at)`,
        [t]
      );
      const [res] = await conn.query(
        `UPDATE ${t} SET event_date = DATE(created_at)
         WHERE created_at IS NOT NULL AND event_date <> DATE(created_at)`
      );
      console.log(`${t}: re-dated ${res.affectedRows} rows`);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  console.log('');
  for (const t of TABLES) {
    const r = await report(t);
    console.log(`${t}: ${r.off} on the wrong day after the fix`);
  }
  process.exit(0);
}

main().catch(err => {
  console.error('❌ fix-analytics-dates failed:', err.message);
  process.exit(1);
});
