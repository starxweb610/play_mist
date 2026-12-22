const db = require('../../config/database');
const { REPORT_REASONS } = require('../../utils/moderation');

// What an admin can do about a report: the label recorded on it, and the
// change made to the reported player.
const ACTIONS = {
  remove_photo: { done: 'Picture removed',      set: 'avatar = NULL' },
  clear_bio:    { done: 'About text removed',   set: 'bio = NULL' },
  reset_name:   { done: 'Display name removed', set: 'display_name = NULL' },
  ban:          { done: 'Player banned',        set: 'is_active = 0' },
};

exports.getIndex = async (req, res) => {
  const status = ['open', 'actioned', 'dismissed'].includes(req.query.status) ? req.query.status : 'open';
  let reports = [];
  try {
    [reports] = await db.query(
      `SELECT r.*, u.username, u.display_name, u.bio, u.avatar, u.is_active,
              rep.username AS reporter,
              r.created_at < NOW() - INTERVAL 24 HOUR AS overdue
       FROM user_reports r
       JOIN users u ON u.id = r.reported_id
       LEFT JOIN users rep ON rep.id = r.reporter_id
       WHERE r.status = ?
       ORDER BY r.created_at ${status === 'open' ? 'ASC' : 'DESC'}
       LIMIT 200`,
      [status]
    );
  } catch (err) {
    console.error('Failed to query reports:', err.message);
    req.flash('error_msg', 'Failed to load reports.');
  }
  res.render('sitehandler/reports/index', {
    title: 'Player Reports', activePage: 'reports', reports, status, reasons: REPORT_REASONS,
  });
};

exports.postAction = async (req, res) => {
  const { action } = req.body;
  try {
    const [[report]] = await db.query(
      `SELECT r.id, r.reported_id, r.action_taken, u.avatar
       FROM user_reports r JOIN users u ON u.id = r.reported_id WHERE r.id = ?`,
      [req.params.id]
    );
    if (!report) {
      req.flash('error_msg', 'Report not found.');
    } else if (action === 'dismiss') {
      await resolve(req, report.id, 'dismissed', 'No action needed');
      req.flash('success_msg', 'Report dismissed.');
    } else if (Object.hasOwn(ACTIONS, action)) {
      const { set, done } = ACTIONS[action];
      await db.query(`UPDATE users SET ${set} WHERE id = ?`, [report.reported_id]);
      if (action === 'remove_photo') deleteUploadedAvatar(report.avatar);
      const taken = [report.action_taken, done].filter(Boolean).join(', ').slice(0, 255);
      await resolve(req, report.id, 'actioned', taken);
      req.flash('success_msg', `${done}.`);
    } else {
      req.flash('error_msg', 'Unknown action.');
    }
  } catch (err) {
    console.error('Report action failed:', err);
    req.flash('error_msg', err.message);
  }
  res.redirect('/sitehandler/reports');
};

const resolve = (req, id, status, action) => db.query(
  'UPDATE user_reports SET status = ?, action_taken = ?, resolved_by = ?, resolved_at = NOW() WHERE id = ?',
  [status, action, req.session.admin.id, id]
);

// Only pictures uploaded to us can be deleted; a Play Games portrait is Google's.
function deleteUploadedAvatar(url) {
  const { deleteObject, keyFromUrl } = require('../../config/r2');
  const key = keyFromUrl(url);
  if (key && key.startsWith('avatars/')) {
    deleteObject(key).catch((e) => console.warn('reported avatar cleanup failed:', e.message));
  }
}
