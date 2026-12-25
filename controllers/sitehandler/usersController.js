const db = require('../../config/database');

const PAGE_SIZES = [10, 25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;
const CONNECTIONS_PAGE_SIZE = 25;

const SORTS = {
  username: 'u.username',
  email:    'u.email',
  credits:  'u.credits',
  status:   'u.is_active',
  created:  'u.created_at',
  tx:       'tx_count',
};

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const toCount = (s) => (/^\d+$/.test(s || '') ? Number(s) : null);

exports.getIndex = (req, res) => {
  res.render('sitehandler/users/index', {
    title: 'Manage Players',
    activePage: 'users',
  });
};

/**
 * GET /sitehandler/users/list — one page of players as JSON.
 * Transactions are only aggregated across every player when the list is
 * filtered or sorted by them; otherwise just the page's players are counted.
 */
exports.getList = async (req, res) => {
  const size = PAGE_SIZES.includes(Number(req.query.size)) ? Number(req.query.size) : DEFAULT_PAGE_SIZE;
  let page = Math.max(1, toCount(req.query.page) || 1);
  const sort = SORTS[req.query.sort] ? req.query.sort : 'created';
  const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
  const q = String(req.query.q || '').trim();
  const txMin = toCount(req.query.txMin);
  const txMax = toCount(req.query.txMax);
  const needsTx = sort === 'tx' || txMin !== null || txMax !== null;

  const where = [];
  const params = [];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    where.push('(u.username LIKE ? OR u.email LIKE ? OR u.display_name LIKE ?)');
    params.push(like, like, like);
  }
  if (req.query.status === '1' || req.query.status === '0') {
    where.push('u.is_active = ?');
    params.push(Number(req.query.status));
  }
  if (isDate(req.query.from)) { where.push('u.created_at >= ?'); params.push(req.query.from); }
  if (isDate(req.query.to)) { where.push('u.created_at < ? + INTERVAL 1 DAY'); params.push(req.query.to); }
  if (txMin !== null) { where.push('COALESCE(t.tx_count, 0) >= ?'); params.push(txMin); }
  if (txMax !== null) { where.push('COALESCE(t.tx_count, 0) <= ?'); params.push(txMax); }

  const join = needsTx
    ? 'LEFT JOIN (SELECT user_id, COUNT(*) AS tx_count FROM credit_transactions GROUP BY user_id) t ON t.user_id = u.id'
    : '';
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderBy = sort === 'tx' ? 'COALESCE(t.tx_count, 0)' : SORTS[sort];

  try {
    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total FROM users u ${join} ${whereSql}`,
      params
    );
    const pages = Math.max(1, Math.ceil(total / size));
    page = Math.min(page, pages);

    const [users] = await db.query(
      `SELECT u.id, u.username, u.display_name, u.email, u.avatar, u.credits, u.is_active, u.created_at
              ${needsTx ? ', COALESCE(t.tx_count, 0) AS tx_count' : ''}
       FROM users u ${join} ${whereSql}
       ORDER BY ${orderBy} ${dir}, u.id ${dir}
       LIMIT ? OFFSET ?`,
      [...params, size, (page - 1) * size]
    );

    if (!needsTx && users.length) {
      const [counts] = await db.query(
        'SELECT user_id, COUNT(*) AS n FROM credit_transactions WHERE user_id IN (?) GROUP BY user_id',
        [users.map((u) => u.id)]
      );
      const byUser = new Map(counts.map((c) => [c.user_id, c.n]));
      users.forEach((u) => { u.tx_count = byUser.get(u.id) || 0; });
    }

    res.json({ users, total, page, pages, size });
  } catch (err) {
    console.error('Failed to query users:', err.message);
    res.status(500).json({ error: 'Could not load players.' });
  }
};

/** GET /sitehandler/users/:id/profile — the popup's details for one player. */
exports.getProfile = async (req, res) => {
  try {
    const [[user]] = await db.query(
      'SELECT id, username, display_name, bio, avatar, is_active, created_at FROM users WHERE id = ?',
      [req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'Player not found.' });

    // Every follow row, banned players included: the admin moderates them too.
    const [[counts]] = await db.query(
      `SELECT
         (SELECT COUNT(*) FROM user_follows WHERE following_id = ?) AS followers,
         (SELECT COUNT(*) FROM user_follows WHERE follower_id = ?)  AS following`,
      [user.id, user.id]
    );
    res.json({ user, followers: counts.followers, following: counts.following });
  } catch (err) {
    console.error('Failed to load player profile:', err.message);
    res.status(500).json({ error: 'Could not load this player.' });
  }
};

/** GET /sitehandler/users/:id/connections?type=followers|following&page=N */
exports.getConnections = async (req, res) => {
  const following = req.query.type === 'following';
  const [mine, theirs] = following ? ['follower_id', 'following_id'] : ['following_id', 'follower_id'];
  const page = Math.max(1, toCount(req.query.page) || 1);
  try {
    // One extra row tells whether there is a next page.
    const [rows] = await db.query(
      `SELECT u.id, u.username, u.display_name, u.avatar, u.is_active
       FROM user_follows f JOIN users u ON u.id = f.${theirs}
       WHERE f.${mine} = ?
       ORDER BY f.created_at DESC, u.id DESC
       LIMIT ? OFFSET ?`,
      [req.params.id, CONNECTIONS_PAGE_SIZE + 1, (page - 1) * CONNECTIONS_PAGE_SIZE]
    );
    res.json({ users: rows.slice(0, CONNECTIONS_PAGE_SIZE), more: rows.length > CONNECTIONS_PAGE_SIZE, page });
  } catch (err) {
    console.error('Failed to load connections:', err.message);
    res.status(500).json({ error: 'Could not load this list.' });
  }
};

exports.getTransactions = async (req, res) => {
  const userId = req.params.id;
  let user = null;
  let transactions = [];
  try {
    const [userRows] = await db.query('SELECT id, username, email, credits FROM users WHERE id = ?', [userId]);
    if (!userRows.length) {
      req.flash('error_msg', 'User not found.');
      return res.redirect('/sitehandler/users');
    }
    user = userRows[0];

    [transactions] = await db.query(
      `SELECT t.id, t.credits_used, t.created_at, t.source, g.title AS gamename
       FROM credit_transactions t
       LEFT JOIN games g ON t.game_id = g.id
       WHERE t.user_id = ?
       ORDER BY t.created_at DESC`,
      [userId]
    );
  } catch (err) {
    console.error('Failed to query transactions:', err.message);
    req.flash('error_msg', 'Failed to retrieve transactions.');
  }

  res.render('sitehandler/users/transactions', {
    title: `Transactions - @${user ? user.username : ''}`,
    activePage: 'users',
    user,
    transactions,
  });
};

exports.postToggle = async (req, res) => {
  try {
    await db.query('UPDATE users SET is_active = NOT is_active WHERE id = ?', [req.params.id]);
    req.flash('success_msg', 'Player status updated.');
    res.redirect('/sitehandler/users');
  } catch (err) {
    req.flash('error_msg', err.message);
    res.redirect('/sitehandler/users');
  }
};

exports.postDelete = async (req, res) => {
  try {
    await db.query('DELETE FROM users WHERE id = ?', [req.params.id]);
    req.flash('success_msg', 'Player removed.');
    res.redirect('/sitehandler/users');
  } catch (err) {
    req.flash('error_msg', err.message);
    res.redirect('/sitehandler/users');
  }
};

exports.postBulk = async (req, res) => {
  const { action, ids } = req.body;
  const idList = Array.isArray(ids) ? ids : ids ? [ids] : [];
  if (!idList.length) {
    req.flash('error_msg', 'No players selected.');
    return res.redirect('/sitehandler/users');
  }
  const placeholders = idList.map(() => '?').join(',');
  try {
    if (action === 'ban') {
      await db.query(`UPDATE users SET is_active = 0 WHERE id IN (${placeholders})`, idList);
      req.flash('success_msg', `${idList.length} player(s) banned.`);
    } else if (action === 'delete') {
      await db.query(`DELETE FROM users WHERE id IN (${placeholders})`, idList);
      req.flash('success_msg', `${idList.length} player(s) deleted.`);
    } else {
      req.flash('error_msg', 'Unknown action.');
    }
  } catch (err) {
    req.flash('error_msg', err.message);
  }
  res.redirect('/sitehandler/users');
};
