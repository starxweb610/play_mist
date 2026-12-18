// Unit tests for controllers/api/socialApi.js: the "now playing" push and the
// rules deciding when it is sent. The database and FCM are stubbed through the
// require cache, so these run without MySQL or Firebase.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const dbPath  = path.resolve(__dirname, '../config/database.js');
const fcmPath = path.resolve(__dirname, '../utils/fcm.js');

// ── stubs ───────────────────────────────────────────────────────────────────
const state = {
  game: null,          // row returned for the catalogue-game lookup, or undefined
  player: null,        // row returned for the player lookup
  prevMinutesAgo: null, // minutes since the previous launch, null = first launch
  followers: [],       // follower ids
  follower: null,      // visible follower row for the new-follower push
  recentlyNotified: false, // pair announced inside the cooldown
  followInsertAffected: 1, // 1 = new follow row, 0 = already following
  queries: [],
  pushes: [],
};

const fakeDb = {
  query: async (sql, params) => {
    state.queries.push({ sql, params });
    if (/FROM games g WHERE g.id = \?/.test(sql)) return [[state.game].filter(Boolean)];
    if (/is_test_account FROM users u WHERE u.id = \?/.test(sql)) return [[state.player].filter(Boolean)];
    if (/TIMESTAMPDIFF\(MINUTE, last_played_at/.test(sql)) {
      return [state.prevMinutesAgo === null ? [] : [{ minutesAgo: state.prevMinutesAgo }]];
    }
    if (/INSERT INTO user_game_activity/.test(sql)) return [{ affectedRows: 1 }];
    if (/SELECT f.follower_id FROM user_follows/.test(sql)) {
      return [state.followers.map((id) => ({ follower_id: id }))];
    }
    if (/AS name, u.avatar FROM users u\s+WHERE u.id = \?/.test(sql)) return [[state.follower].filter(Boolean)];
    if (/SELECT notify_new_follower FROM users WHERE id = \?/.test(sql)) return [[{ notify_new_follower: state.targetNewFollowerPref }]];
    if (/SELECT 1 AS hit FROM user_follow_notifications/.test(sql)) return [state.recentlyNotified ? [{ hit: 1 }] : []];
    if (/INSERT INTO user_follow_notifications/.test(sql)) return [{ affectedRows: 1 }];
    if (/SELECT u.id, .* AS name, u.avatar, u.level, u.created_at/s.test(sql)) return [[{ id: params[0], name: 'X' }]];
    if (/INSERT IGNORE INTO user_follows/.test(sql)) return [{ affectedRows: state.followInsertAffected }];
    if (/AS followers,/.test(sql)) return [[{ followers: 1, following: 1 }]];
    throw new Error('unexpected query: ' + sql);
  },
};
const fakeFcm = {
  sendToUsers: async (ids, msg) => { state.pushes.push({ ids, msg }); return ids.length; },
};

require.cache[dbPath]  = { id: dbPath,  filename: dbPath,  loaded: true, exports: fakeDb };
require.cache[fcmPath] = { id: fcmPath, filename: fcmPath, loaded: true, exports: fakeFcm };
const social = require('../controllers/api/socialApi');

// ── helpers ─────────────────────────────────────────────────────────────────
const GAME   = { id: 7, title: 'Sky Hopper', secondary_thumbnail: 'https://cdn/x/banner.webp', thumbnail_url: 'https://cdn/x/cover.webp' };
const PLAYER = { id: 42, name: 'NovaFox', is_test_account: 0 };

function reset(overrides = {}) {
  Object.assign(state, {
    game: GAME, player: PLAYER, prevMinutesAgo: null, followers: [5, 6],
    follower: null, recentlyNotified: false, followInsertAffected: 1, targetNewFollowerPref: 1,
    queries: [], pushes: [],
  }, overrides);
}

async function callRecordPlay(gameId = '7') {
  const req = { user: { id: PLAYER.id }, params: { gameId } };
  let body, status = 200;
  const res = {
    headersSent: false,
    status(code) { status = code; return this; },
    json(b) { body = b; this.headersSent = true; return this; },
  };
  await social.recordPlay(req, res);
  // notifyFollowers runs after the response; let it finish.
  await new Promise((r) => setImmediate(r));
  return { status, body };
}

// ── tests ───────────────────────────────────────────────────────────────────
test('notification text, image and tap data', () => {
  const n = social.buildPlayingNotification(PLAYER, GAME);
  assert.equal(n.body, 'Hey, NovaFox is now playing Sky Hopper. Click to join the game!');
  assert.match(n.title, /NovaFox is playing Sky Hopper/);
  assert.equal(n.imageUrl, GAME.secondary_thumbnail, 'uses the game banner');
  assert.deepEqual(n.data, { type: 'friend_playing', game_id: 7, user_id: 42 });

  const noBanner = social.buildPlayingNotification(PLAYER, { ...GAME, secondary_thumbnail: null });
  assert.equal(noBanner.imageUrl, GAME.thumbnail_url, 'falls back to the cover');
});

test('first launch records the play and pushes to every follower', async () => {
  reset();
  const { status, body } = await callRecordPlay();
  assert.equal(status, 200);
  assert.deepEqual(body, { recorded: true, notified: true });
  assert.ok(state.queries.some((q) => /INSERT INTO user_game_activity/.test(q.sql)));
  assert.equal(state.pushes.length, 1);
  assert.deepEqual(state.pushes[0].ids, [5, 6]);
});

test('a relaunch inside the cooldown records but does not push again', async () => {
  reset({ prevMinutesAgo: 5 });
  const { body } = await callRecordPlay();
  assert.deepEqual(body, { recorded: true, notified: false });
  assert.equal(state.pushes.length, 0);
});

test('a launch after the cooldown pushes again', async () => {
  reset({ prevMinutesAgo: 31 });
  const { body } = await callRecordPlay();
  assert.equal(body.notified, true);
  assert.equal(state.pushes.length, 1);
});

test('no followers: recorded, nothing sent', async () => {
  reset({ followers: [] });
  const { body } = await callRecordPlay();
  assert.equal(body.recorded, true);
  assert.equal(state.pushes.length, 0);
});

test('demo, Test Lab or unlisted game: nothing recorded or sent', async () => {
  reset({ game: null });
  const { body } = await callRecordPlay();
  assert.deepEqual(body, { recorded: false });
  assert.ok(!state.queries.some((q) => /INSERT INTO user_game_activity/.test(q.sql)));
  assert.equal(state.pushes.length, 0);
});

test('Test Lab account: nothing recorded or sent', async () => {
  reset({ player: { ...PLAYER, is_test_account: 1 } });
  const { body } = await callRecordPlay();
  assert.deepEqual(body, { recorded: false });
  assert.equal(state.pushes.length, 0);
});

test('malformed game id is a 400', async () => {
  reset();
  for (const bad of ['abc', '0', '-3', '7x', '1.5']) {
    const { status } = await callRecordPlay(bad);
    assert.equal(status, 400, bad);
  }
  assert.equal(state.queries.length, 0);
});

// ── "X has started following you!" ─────────────────────────────────────────
const FOLLOWER = { id: 42, name: 'NovaFox', avatar: 'https://lh3.googleusercontent.com/a/nova.png' };

test('new-follower notification text, photo and tap data', () => {
  const n = social.buildNewFollowerNotification(FOLLOWER);
  assert.equal(n.body, 'NovaFox has started following you!');
  assert.equal(n.imageUrl, FOLLOWER.avatar, "uses the follower's profile photo");
  assert.deepEqual(n.data, { type: 'new_follower', user_id: 42 });
  assert.equal(social.buildNewFollowerNotification({ ...FOLLOWER, avatar: null }).imageUrl, null);
});

test('first follow of a pair pushes to the followed player only', async () => {
  reset({ follower: FOLLOWER });
  assert.equal(await social.notifyNewFollower(42, 9), true);
  assert.equal(state.pushes.length, 1);
  assert.deepEqual(state.pushes[0].ids, [9]);
  assert.ok(state.queries.some((q) => /INSERT INTO user_follow_notifications/.test(q.sql)));
});

test('followed player turned new-follower pushes off: no push, no stamp', async () => {
  reset({ follower: FOLLOWER, targetNewFollowerPref: 0 });
  assert.equal(await social.notifyNewFollower(42, 9), false);
  assert.equal(state.pushes.length, 0);
  assert.ok(!state.queries.some((q) => /INSERT INTO user_follow_notifications/.test(q.sql)));
});

test('only followers who want "now playing" pushes are asked for', async () => {
  reset();
  await callRecordPlay();
  const q = state.queries.find((x) => /SELECT f.follower_id FROM user_follows/.test(x.sql));
  assert.match(q.sql, /u\.notify_following_playing = 1/);
});

test('refollow inside the 24 h cooldown: no push', async () => {
  reset({ follower: FOLLOWER, recentlyNotified: true });
  assert.equal(await social.notifyNewFollower(42, 9), false);
  assert.equal(state.pushes.length, 0);
});

test('hidden (Test Lab / deactivated) follower: no push', async () => {
  reset({ follower: null });
  assert.equal(await social.notifyNewFollower(42, 9), false);
  assert.equal(state.pushes.length, 0);
});

async function callFollow() {
  const handlers = {};
  const req = { user: { id: 42 }, params: { userId: '9' } };
  let body, status = 200;
  const res = {
    status(code) { status = code; return this; },
    json(b) { body = b; handlers.finish?.(); return this; },
    on(ev, fn) { handlers[ev] = fn; },
  };
  await social.follow(req, res);
  // The push is sent after the response; give its queries time to settle.
  await new Promise((r) => setTimeout(r, 20));
  return { status, body };
}

test('follow endpoint: a new follow pushes, an existing one does not', async () => {
  reset({ follower: FOLLOWER });
  let r = await callFollow();
  assert.equal(r.status, 200);
  assert.equal(r.body.isFollowing, true);
  assert.equal(state.pushes.length, 1, 'new follow → push');

  reset({ follower: FOLLOWER, followInsertAffected: 0 });
  r = await callFollow();
  assert.equal(r.body.isFollowing, true);
  assert.equal(state.pushes.length, 0, 'already following → silent');
});
