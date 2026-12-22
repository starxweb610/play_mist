/**
 * controllers/api/moderationApi.js
 * Reporting and blocking players (rules and SQL: utils/moderation.js).
 *
 *   POST   /api/v1/users/:userId/report   { reason, details? }
 *   POST   /api/v1/users/:userId/block
 *   DELETE /api/v1/users/:userId/block
 *   GET    /api/v1/blocked-players
 *
 * The other player is never told about any of these.
 */
const db = require('../../config/database');
const { sendMail } = require('../../utils/mailer');
const { REPORT_REASONS, parseReport } = require('../../utils/moderation');
const { countFollows, countFollowRequests } = require('./socialApi');

const REPORTS_PER_DAY = 20;
const PUBLIC_NAME = `COALESCE(NULLIF(TRIM(u.display_name), ''), u.username)`;

const toId = (v) => (/^[1-9]\d{0,9}$/.test(String(v)) ? Number(v) : null);

// The player in the URL, or null after answering 400/404. Doesn't apply
// blocks: someone who blocked you can still be reported or blocked.
async function findTarget(req, res, selfError) {
  const userId = toId(req.params.userId);
  if (!userId) { res.status(400).json({ error: 'Invalid user id' }); return null; }
  if (userId === req.user.id) { res.status(400).json({ error: selfError }); return null; }
  const [[user]] = await db.query(
    `SELECT u.id, u.username, ${PUBLIC_NAME} AS name, u.bio, u.avatar FROM users u WHERE u.id = ?`,
    [userId]
  );
  if (!user) { res.status(404).json({ error: 'Player not found' }); return null; }
  return user;
}

exports.reportPlayer = async (req, res) => {
  try {
    const report = parseReport(req.body);
    if (!report) return res.status(400).json({ error: 'Please choose a reason' });
    const target = await findTarget(req, res, 'You can’t report yourself');
    if (!target) return undefined;

    const snapshot = [target.name, target.bio, target.avatar];
    const [[open]] = await db.query(
      `SELECT id FROM user_reports WHERE reporter_id = ? AND reported_id = ? AND status = 'open' LIMIT 1`,
      [req.user.id, target.id]
    );
    if (open) {
      await db.query(
        `UPDATE user_reports SET reason = ?, details = ?, snapshot_name = ?, snapshot_bio = ?, snapshot_avatar = ?
         WHERE id = ?`,
        [report.reason, report.details, ...snapshot, open.id]
      );
      return res.json({ reported: true });
    }

    const [[recent]] = await db.query(
      'SELECT COUNT(*) AS n FROM user_reports WHERE reporter_id = ? AND created_at > NOW() - INTERVAL 24 HOUR',
      [req.user.id]
    );
    if (Number(recent.n) >= REPORTS_PER_DAY) {
      return res.status(429).json({ error: 'You’ve sent a lot of reports today. Please try again tomorrow.' });
    }

    const [ins] = await db.query(
      `INSERT INTO user_reports
         (reporter_id, reported_id, reason, details, snapshot_name, snapshot_bio, snapshot_avatar)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, target.id, report.reason, report.details, ...snapshot]
    );
    res.json({ reported: true });
    // After the answer: a slow or failing mail server must not fail a report.
    emailAdmins(ins.insertId, target, report).catch((err) =>
      console.error('report email failed:', err.message));
    return undefined;
  } catch (err) {
    console.error('reportPlayer error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Could not send the report' });
    return undefined;
  }
};

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function emailAdmins(reportId, target, { reason, details }) {
  const appUrl = (process.env.APP_URL || 'https://playmist.app').replace(/\/+$/, '');
  return sendMail({
    to: process.env.REPORTS_EMAIL || 'support@playmist.app',
    subject: `Player report #${reportId}: ${REPORT_REASONS[reason]}`,
    html: `<p><strong>@${escapeHtml(target.username)}</strong> was reported: ${escapeHtml(REPORT_REASONS[reason])}.</p>
           ${details ? `<p>${escapeHtml(details)}</p>` : ''}
           <p>Please review it within 24 hours: <a href="${appUrl}/sitehandler/reports">${appUrl}/sitehandler/reports</a></p>`,
  });
}

/**
 * Blocks a player and drops every follow and request between the two, in one
 * transaction. Returns the caller's own counts, which may have changed.
 */
exports.blockPlayer = async (req, res) => {
  const me = req.user.id;
  let conn;
  try {
    const target = await findTarget(req, res, 'You can’t block yourself');
    if (!target) return undefined;

    conn = await db.getConnection();
    await conn.beginTransaction();
    await conn.query('INSERT IGNORE INTO user_blocks (blocker_id, blocked_id) VALUES (?, ?)', [me, target.id]);
    const pair = [me, target.id, target.id, me];
    await conn.query(
      `DELETE FROM user_follows
       WHERE (follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?)`, pair);
    await conn.query(
      `DELETE FROM user_follow_requests
       WHERE (requester_id = ? AND target_id = ?) OR (requester_id = ? AND target_id = ?)`, pair);
    await conn.commit();
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('blockPlayer error:', err);
    return res.status(500).json({ error: 'Could not block this player' });
  } finally {
    if (conn) conn.release();
  }

  // The block is saved: failing to count must not report it as failed.
  try {
    const [counts, followRequestsCount] = await Promise.all([countFollows(me), countFollowRequests(me)]);
    return res.json({ blocked: true, ...counts, followRequestsCount });
  } catch (err) {
    console.error('blockPlayer counts error:', err);
    return res.json({ blocked: true });
  }
};

exports.unblockPlayer = async (req, res) => {
  const userId = toId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'Invalid user id' });
  try {
    await db.query('DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?', [req.user.id, userId]);
    return res.json({ blocked: false });
  } catch (err) {
    console.error('unblockPlayer error:', err);
    return res.status(500).json({ error: 'Could not unblock this player' });
  }
};

exports.getBlockedPlayers = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT u.id, ${PUBLIC_NAME} AS name, u.username, u.avatar
       FROM user_blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = ?
       ORDER BY b.created_at DESC, u.id DESC`,
      [req.user.id]
    );
    return res.json({
      users: rows.map((r) => ({
        userId: r.id, name: r.name, username: r.username || null, avatar: r.avatar || null,
      })),
    });
  } catch (err) {
    console.error('getBlockedPlayers error:', err);
    return res.status(500).json({ error: 'Could not load blocked players' });
  }
};
