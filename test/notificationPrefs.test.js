// Notification switches: utils/notificationPrefs.js, the update endpoint
// (profileApi.updateNotificationPrefs) and the new-game broadcast filter
// (fcm.sendBroadcast). Database stubbed; Firebase is not configured here, so
// fcm only counts the devices it would send to.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
const state = { prefs: { notify_following_playing: 1, notify_new_follower: 1, notify_new_game: 1 }, queries: [] };
require.cache[path.resolve(__dirname, '../config/database.js')] = {
  exports: {
    query: async (sql, params) => {
      state.queries.push({ sql, params });
      if (/^UPDATE users SET notify_/.test(sql)) {
        sql.match(/notify_\w+/g).forEach((col, i) => { state.prefs[col] = params[i]; });
        return [{ affectedRows: 1 }];
      }
      if (/SELECT notify_following_playing, notify_new_follower, notify_new_game FROM users/.test(sql)) return [[state.prefs]];
      if (/FROM push_tokens/.test(sql)) return [[{ fcm_token: 't1', platform: 'ios' }]];
      if (/INSERT INTO notifications/.test(sql)) return [{ insertId: 1 }];
      throw new Error(`unexpected query: ${sql}`);
    },
  },
};

const { prefsFromRow, updatesFromBody } = require('../utils/notificationPrefs');
const profileApi = require('../controllers/api/profileApi');
const fcm = require('../utils/fcm');

function call(handler, body) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); },
    };
    handler({ body, user: { id: 3 } }, res);
  });
}

test('everything is on unless a column says 0', () => {
  assert.deepEqual(prefsFromRow({}), { followingPlaying: true, newFollower: true, newGame: true });
  assert.deepEqual(prefsFromRow({ notify_new_game: 0 }), { followingPlaying: true, newFollower: true, newGame: false });
});

test('only known keys with boolean values are updated', () => {
  assert.equal(updatesFromBody({}), null);
  assert.equal(updatesFromBody({ newGame: 'no', admin: true }), null);
  assert.deepEqual(updatesFromBody({ newGame: false, newFollower: true }),
    { columns: ['notify_new_follower', 'notify_new_game'], values: [1, 0] });
});

test('POST /user/notification-preferences saves and returns all three', async () => {
  const r = await call(profileApi.updateNotificationPrefs, { followingPlaying: false });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.notificationPrefs, { followingPlaying: false, newFollower: true, newGame: true });
  const bad = await call(profileApi.updateNotificationPrefs, { followingPlaying: 'off' });
  assert.equal(bad.status, 400);
});

test('new-game broadcasts leave out players who turned them off', async () => {
  state.queries = [];
  await fcm.sendAndSaveNotification({ type: 'new_game', title: 't', body: 'b', data: { type: 'new_game' } });
  const q = state.queries.find((x) => /FROM push_tokens/.test(x.sql));
  assert.match(q.sql, /LEFT JOIN users u ON u.id = pt.user_id/);
  assert.match(q.sql, /u\.notify_new_game = 1/);
});

test('admin announcements still go to every device', async () => {
  state.queries = [];
  await fcm.sendAndSaveNotification({ type: 'custom', title: 't', body: 'b' });
  const q = state.queries.find((x) => /FROM push_tokens/.test(x.sql));
  assert.doesNotMatch(q.sql, /notify_/);
});

test('an unknown preference column is refused, never put into SQL', async () => {
  await assert.rejects(fcm.sendBroadcast({ title: 't', body: 'b', optOutColumn: 'id; DROP TABLE users' }), /Unknown notification preference/);
});
