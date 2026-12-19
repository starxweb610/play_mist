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
  alreadyFollowing: false,   // an accepted follow exists for the pair
  requestInsertAffected: 1,  // 1 = new request row, 0 = request already waiting
  requestDeleteAffected: 1,  // rows the accept/decline DELETE removes
  pendingCount: 0,           // follow requests still waiting after an answer
  searchRows: [],
  tx: [],                    // transaction calls, in order
  queries: [],
  pushes: [],
};

const fakeDb = {
  getConnection: async () => ({
    beginTransaction: async () => { state.tx.push('begin'); },
    commit: async () => { state.tx.push('commit'); },
    rollback: async () => { state.tx.push('rollback'); },
    release: () => { state.tx.push('release'); },
    query: (sql, params) => fakeDb.query(sql, params),
  }),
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
    if (/FROM user_follows WHERE follower_id = \? AND following_id = \?/.test(sql) && /AS hit/.test(sql)) {
      return [state.alreadyFollowing ? [{ hit: 1 }] : []];
    }
    if (/INSERT IGNORE INTO user_follow_requests/.test(sql)) return [{ affectedRows: state.requestInsertAffected }];
    if (/DELETE FROM user_follow_requests/.test(sql)) return [{ affectedRows: state.requestDeleteAffected }];
    if (/DELETE FROM user_follows/.test(sql)) return [{ affectedRows: 1 }];
    if (/INSERT IGNORE INTO user_follows/.test(sql)) return [{ affectedRows: 1 }];
    if (/COUNT\(\*\) AS n FROM user_follow_requests/.test(sql)) return [[{ n: state.pendingCount }]];
    if (/AS follow_status\s+FROM users u/.test(sql)) return [state.searchRows];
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
    follower: null, recentlyNotified: false, targetNewFollowerPref: 1,
    alreadyFollowing: false, requestInsertAffected: 1, requestDeleteAffected: 1, pendingCount: 0,
    searchRows: [], tx: [], queries: [], pushes: [],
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

// ── Follow requests ─────────────────────────────────────────────────────────
const FOLLOWER = { id: 42, name: 'NovaFox', avatar: 'https://lh3.googleusercontent.com/a/nova.png' };

test('follow-request notification text, photo and tap data', () => {
  const n = social.buildFollowRequestNotification(FOLLOWER);
  assert.equal(n.body, 'NovaFox wants to follow you. Tap to accept or decline.');
  assert.equal(n.imageUrl, FOLLOWER.avatar, "uses the asker's profile photo");
  assert.deepEqual(n.data, { type: 'follow_request', user_id: 42 });
  assert.equal(social.buildFollowRequestNotification({ ...FOLLOWER, avatar: null }).imageUrl, null);
});

test('request-accepted notification text and tap data', () => {
  const n = social.buildFollowAcceptedNotification(FOLLOWER);
  assert.match(n.body, /^NovaFox accepted your follow request\./);
  assert.deepEqual(n.data, { type: 'follow_accepted', user_id: 42 });
});

test('first request of a pair pushes to the player asked only', async () => {
  reset({ follower: FOLLOWER });
  assert.equal(await social.notifyFollowRequest(42, 9), true);
  assert.equal(state.pushes.length, 1);
  assert.deepEqual(state.pushes[0].ids, [9]);
  assert.equal(state.pushes[0].msg.data.type, 'follow_request');
  assert.ok(state.queries.some((q) => /INSERT INTO user_follow_notifications/.test(q.sql)));
});

test('player asked turned follower pushes off: no push, no stamp', async () => {
  reset({ follower: FOLLOWER, targetNewFollowerPref: 0 });
  assert.equal(await social.notifyFollowRequest(42, 9), false);
  assert.equal(state.pushes.length, 0);
  assert.ok(!state.queries.some((q) => /INSERT INTO user_follow_notifications/.test(q.sql)));
});

test('only followers who want "now playing" pushes are asked for', async () => {
  reset();
  await callRecordPlay();
  const q = state.queries.find((x) => /SELECT f.follower_id FROM user_follows/.test(x.sql));
  assert.match(q.sql, /u\.notify_following_playing = 1/);
});

test('request again inside the 24 h cooldown: no push', async () => {
  reset({ follower: FOLLOWER, recentlyNotified: true });
  assert.equal(await social.notifyFollowRequest(42, 9), false);
  assert.equal(state.pushes.length, 0);
});

test('hidden (Test Lab / deactivated) asker: no push', async () => {
  reset({ follower: null });
  assert.equal(await social.notifyFollowRequest(42, 9), false);
  assert.equal(state.pushes.length, 0);
});

function fakeRes() {
  const handlers = {};
  const out = { status: 200, body: undefined };
  out.res = {
    headersSent: false,
    status(code) { out.status = code; return this; },
    json(b) { out.body = b; this.headersSent = true; handlers.finish?.(); return this; },
    on(ev, fn) { handlers[ev] = fn; },
  };
  return out;
}
const settle = () => new Promise((r) => setTimeout(r, 20));

async function call(handler, { userId = 42, params = { userId: '9' }, query = {} } = {}) {
  const out = fakeRes();
  await handler({ user: { id: userId }, params, query }, out.res);
  // Pushes are sent after the response; give their queries time to settle.
  await settle();
  return out;
}

test('follow asks: a new request pushes and does not make a follower', async () => {
  reset({ follower: FOLLOWER });
  let r = await call(social.follow);
  assert.equal(r.status, 200);
  assert.equal(r.body.followStatus, 'requested');
  assert.equal(r.body.isFollowing, false);
  assert.ok(!state.queries.some((q) => /INSERT IGNORE INTO user_follows/.test(q.sql)), 'no follow row yet');
  assert.equal(state.pushes.length, 1, 'new request → push');

  reset({ follower: FOLLOWER, requestInsertAffected: 0 });
  r = await call(social.follow);
  assert.equal(r.body.followStatus, 'requested');
  assert.equal(state.pushes.length, 0, 'request already waiting → silent');
});

test('follow when already following: unchanged, no request, no push', async () => {
  reset({ follower: FOLLOWER, alreadyFollowing: true });
  const r = await call(social.follow);
  assert.equal(r.body.followStatus, 'following');
  assert.equal(r.body.isFollowing, true);
  assert.ok(!state.queries.some((q) => /user_follow_requests/.test(q.sql)));
  assert.equal(state.pushes.length, 0);
});

test('following yourself is a 400', async () => {
  reset();
  const r = await call(social.follow, { userId: 9 });
  assert.equal(r.status, 400);
});

test('unfollow also withdraws a waiting request', async () => {
  reset();
  const r = await call(social.unfollow);
  assert.equal(r.body.followStatus, 'none');
  assert.ok(state.queries.some((q) => /DELETE FROM user_follows/.test(q.sql)));
  const del = state.queries.find((q) => /DELETE FROM user_follow_requests/.test(q.sql));
  assert.deepEqual(del.params, [42, 9], 'only the caller’s own request');
});

test('accept moves the request into follows in one transaction and tells the asker', async () => {
  reset({ follower: FOLLOWER, pendingCount: 2 });
  // The caller (9) accepts 42's request.
  const r = await call(social.acceptFollowRequest, { userId: 9, params: { userId: '42' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, true);
  assert.equal(r.body.followRequestsCount, 2);
  assert.deepEqual(state.tx, ['begin', 'commit', 'release']);
  const del = state.queries.find((q) => /DELETE FROM user_follow_requests/.test(q.sql));
  assert.deepEqual(del.params, [42, 9], 'request from 42 to 9');
  const ins = state.queries.find((q) => /INSERT IGNORE INTO user_follows/.test(q.sql));
  assert.deepEqual(ins.params, [42, 9], '42 now follows 9');
  assert.equal(state.pushes.length, 1);
  assert.deepEqual(state.pushes[0].ids, [42]);
  assert.equal(state.pushes[0].msg.data.type, 'follow_accepted');
});

test('accepting a request that is gone is a 404 and changes nothing', async () => {
  reset({ follower: FOLLOWER, requestDeleteAffected: 0 });
  const r = await call(social.acceptFollowRequest, { userId: 9, params: { userId: '42' } });
  assert.equal(r.status, 404);
  assert.deepEqual(state.tx, ['begin', 'rollback', 'release']);
  assert.ok(!state.queries.some((q) => /INSERT IGNORE INTO user_follows/.test(q.sql)));
  assert.equal(state.pushes.length, 0);
});

test('accepter turned follower pushes off on the asker side: accepted, no push', async () => {
  reset({ follower: FOLLOWER, targetNewFollowerPref: 0 });
  const r = await call(social.acceptFollowRequest, { userId: 9, params: { userId: '42' } });
  assert.equal(r.body.accepted, true);
  assert.equal(state.pushes.length, 0);
});

test('decline drops the request silently', async () => {
  reset({ pendingCount: 0 });
  const r = await call(social.declineFollowRequest, { userId: 9, params: { userId: '42' } });
  assert.equal(r.body.declined, true);
  assert.equal(r.body.followRequestsCount, 0);
  assert.ok(!state.queries.some((q) => /INSERT IGNORE INTO user_follows/.test(q.sql)));
  assert.equal(state.pushes.length, 0);
});

// ── Player search ───────────────────────────────────────────────────────────
const searchQuery = () => state.queries.find((q) => /AS follow_status\s+FROM users u/.test(q.sql));

test('search by name or @username: contains-match on both, never email', async () => {
  reset({ searchRows: [{ id: 185, name: 'Suruchi', username: 'BeamingParticle', avatar: null, level: 8, follow_status: 'none' }] });
  social._resetSearchLimit();
  const r = await call(social.searchPlayers, { query: { q: '@Beaming' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.users[0], {
    userId: 185, name: 'Suruchi', username: 'BeamingParticle', avatar: null, level: 8,
    followStatus: 'none', isFollowing: false, isMe: false,
  });
  const q = searchQuery();
  assert.match(q.sql, /u\.display_name LIKE \? OR u\.username LIKE \?/);
  assert.doesNotMatch(q.sql, /email/);
  assert.ok(q.params.includes('%Beaming%'), 'leading @ dropped');
  assert.match(q.sql, /is_test_account = 0/);
  assert.ok(!('email' in r.body.users[0]));
});

test('search by email: exact verified address only', async () => {
  reset();
  social._resetSearchLimit();
  await call(social.searchPlayers, { query: { q: ' XYZ@Gmail.com ' } });
  const q = searchQuery();
  assert.match(q.sql, /u\.email = \? AND u\.email_verified = 1/);
  assert.doesNotMatch(q.sql, /LIKE/);
  assert.ok(q.params.includes('xyz@gmail.com'));
});

test('search: LIKE wildcards in the query are matched literally', async () => {
  reset();
  social._resetSearchLimit();
  await call(social.searchPlayers, { query: { q: '100%_a' } });
  assert.ok(searchQuery().params.includes('%100\\%\\_a%'));
});

test('search: too short a query returns nothing without querying', async () => {
  reset();
  social._resetSearchLimit();
  for (const q of ['', 'a', '@', '@b']) {
    const r = await call(social.searchPlayers, { query: { q } });
    assert.deepEqual(r.body, { users: [] });
  }
  assert.equal(searchQuery(), undefined);
});

test('search: past 60 a minute the player gets a 429', async () => {
  reset();
  social._resetSearchLimit();
  let last;
  for (let i = 0; i < 61; i++) last = await call(social.searchPlayers, { query: { q: 'nova' } });
  assert.equal(last.status, 429);
});
