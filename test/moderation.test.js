// Unit tests for reporting, blocking and the free-text word filter. The
// database, mailer and FCM are stubbed through the require cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const stub = (file, exports) => {
  const p = path.resolve(__dirname, file);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

const state = {};
const reset = () => Object.assign(state, {
  target: { id: 9, username: 'bad.player', name: 'Bad', bio: 'b', avatar: null },
  open: null, recent: 0, failOn: null, queries: [], tx: [], mails: [],
});
const query = async (sql, params) => {
  state.queries.push({ sql, params });
  if (state.failOn?.test(sql)) throw new Error('boom');
  if (/u\.bio, u\.avatar FROM users u/.test(sql)) return [[state.target].filter(Boolean)];
  if (/SELECT id FROM user_reports/.test(sql)) return [[state.open].filter(Boolean)];
  if (/COUNT\(\*\) AS n FROM user_reports/.test(sql)) return [[{ n: state.recent }]];
  if (/INSERT INTO user_reports/.test(sql)) return [{ insertId: 5 }];
  if (/AS followers,/.test(sql)) return [[{ followers: 2, following: 3 }]];
  if (/AS n FROM user_follow_requests/.test(sql)) return [[{ n: 1 }]];
  return [{ affectedRows: 1 }];
};
stub('../config/database.js', {
  query,
  getConnection: async () => ({
    query,
    beginTransaction: async () => { state.tx.push('begin'); },
    commit: async () => { state.tx.push('commit'); },
    rollback: async () => { state.tx.push('rollback'); },
    release: () => { state.tx.push('release'); },
  }),
});
stub('../utils/fcm.js', {});
stub('../utils/mailer.js', { sendMail: async (m) => { state.mails.push(m); } });

const api = require('../controllers/api/moderationApi');
const { containsBlockedWord, parseReport, REPORT_DETAILS_MAX } = require('../utils/moderation');

const call = async (handler, { userId = '9', body, me = 1 } = {}) => {
  const res = { code: 200, headersSent: false,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; } };
  await handler({ params: { userId }, body, user: { id: me } }, res);
  return res;
};
const ran = (re) => state.queries.filter((q) => re.test(q.sql));
test.beforeEach(reset);

test('word filter: catches offensive words, ignores innocent look-alikes', () => {
  for (const bad of ['what the FUCK', 'you b1 bitches', 'fuckyou', 'shit!', 'kys', 'fuck123']) {
    assert.equal(containsBlockedWord(bad), true, bad);
  }
  for (const ok of ['Hello, class!', 'getting closer to #1', 'I select & update - 100% (fun)', 'Cassandra', 'shell games', '', null]) {
    assert.equal(containsBlockedWord(ok), false, String(ok));
  }
});

test('parseReport: known reasons only, details trimmed and capped', () => {
  assert.equal(parseReport({ reason: 'nope' }), null);
  assert.equal(parseReport({ reason: 'constructor' }), null);
  assert.equal(parseReport(undefined), null);
  assert.deepEqual(parseReport({ reason: 'bio', details: '  ' }), { reason: 'bio', details: null });
  assert.equal(parseReport({ reason: 'other', details: 'x'.repeat(900) }).details.length, REPORT_DETAILS_MAX);
});

test('report: stores the reason with a snapshot and emails the admins, escaped', async () => {
  const res = await call(api.reportPlayer, { body: { reason: 'bio', details: '<b>hi</b>' } });
  assert.deepEqual(res.body, { reported: true });
  assert.deepEqual(ran(/INSERT INTO user_reports/)[0].params, [1, 9, 'bio', '<b>hi</b>', 'Bad', 'b', null]);
  assert.equal(state.mails.length, 1);
  assert.ok(!state.mails[0].html.includes('<b>hi</b>'));
});

test('report: again while the first is open updates it, with no second email', async () => {
  state.open = { id: 5 };
  await call(api.reportPlayer, { body: { reason: 'photo' } });
  assert.equal(ran(/INSERT INTO user_reports/).length, 0);
  assert.equal(ran(/UPDATE user_reports/).length, 1);
  assert.equal(state.mails.length, 0);
});

test('report: refuses bad reasons, yourself, unknown players and floods', async () => {
  assert.equal((await call(api.reportPlayer, { body: {} })).code, 400);
  assert.equal((await call(api.reportPlayer, { body: { reason: 'bio' }, me: 9 })).code, 400);
  assert.equal((await call(api.reportPlayer, { body: { reason: 'bio' }, userId: '9x' })).code, 400);
  state.recent = 20;
  assert.equal((await call(api.reportPlayer, { body: { reason: 'bio' } })).code, 429);
  state.target = null;
  assert.equal((await call(api.reportPlayer, { body: { reason: 'bio' } })).code, 404);
  assert.equal(ran(/INSERT INTO user_reports/).length, 0);
});

test('block: saves the block and drops follows and requests both ways, in one transaction', async () => {
  const res = await call(api.blockPlayer);
  assert.deepEqual(res.body, { blocked: true, followersCount: 2, followingCount: 3, followRequestsCount: 1 });
  assert.deepEqual(ran(/INSERT IGNORE INTO user_blocks/)[0].params, [1, 9]);
  assert.deepEqual(ran(/DELETE FROM user_follows/)[0].params, [1, 9, 9, 1]);
  assert.deepEqual(ran(/DELETE FROM user_follow_requests/)[0].params, [1, 9, 9, 1]);
  assert.deepEqual(state.tx, ['begin', 'commit', 'release']);
});

test('block: a failure rolls back; a failed count still reports the block', async () => {
  state.failOn = /DELETE FROM user_follows/;
  assert.equal((await call(api.blockPlayer)).code, 500);
  assert.deepEqual(state.tx, ['begin', 'rollback', 'release']);
  reset();
  state.failOn = /AS followers,/;
  assert.deepEqual((await call(api.blockPlayer)).body, { blocked: true });
});

test('block: not yourself', async () => {
  assert.equal((await call(api.blockPlayer, { me: 9 })).code, 400);
  assert.equal(ran(/user_blocks/).length, 0);
});
