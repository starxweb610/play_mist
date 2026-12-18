// Unit tests for Game Center sign-in: utils/gamecenter.js (signature checks)
// and the /auth/gamecenter and /auth/gamecenter/link handlers in authApi.js.
// The database and Apple's certificate are stubbed, so these run offline.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');

// ── a fake Apple certificate signed by a key we hold ────────────────────────
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const NOW = Date.parse('2026-12-18T12:00:00Z');
const appleCert = {
  subject: 'C=US\nST=California\nL=Cupertino\nO=Apple Inc.\nCN=Apple Inc.',
  validFrom: 'Mar 17 00:00:00 2026 GMT',
  validTo: 'May 27 23:59:59 2027 GMT',
  publicKey,
};
const URL_OK = 'https://static.gc.apple.com/public-key/gc-prod-12.cer';

function signed({ playerId = 'T:_abc123', bundleId = 'com.playmist.app', timestamp = NOW - 1000, key = privateKey } = {}) {
  const salt = crypto.randomBytes(4);
  const ts = Buffer.alloc(8); ts.writeBigUInt64BE(BigInt(timestamp));
  const payload = Buffer.concat([Buffer.from(playerId), Buffer.from(bundleId), ts, salt]);
  return {
    playerId, bundleId, publicKeyUrl: URL_OK, timestamp: String(timestamp),
    salt: salt.toString('base64'),
    signature: crypto.sign('sha256', payload, key).toString('base64'),
  };
}

const { verifyIdentity, isApplePublicKeyUrl, GameCenterError } = require('../utils/gamecenter');
const opts = { loadCert: async () => appleCert, now: NOW };

test('accepts a valid Apple signature', async () => {
  assert.deepEqual(await verifyIdentity(signed(), opts), { playerId: 'T:_abc123' });
});

test('rejects a player ID the signature does not cover', async () => {
  const body = { ...signed(), playerId: 'T:_someoneElse' };
  await assert.rejects(verifyIdentity(body, opts), e => e instanceof GameCenterError && e.reason === 'invalid');
});

test('rejects a signature from another key', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verifyIdentity(signed({ key: other }), opts), /does not match/);
});

test('rejects another app\'s bundle ID', async () => {
  await assert.rejects(verifyIdentity(signed({ bundleId: 'com.other.app' }), opts), /bundle ID/);
});

test('rejects an old signature', async () => {
  await assert.rejects(verifyIdentity(signed({ timestamp: NOW - 2 * 60 * 60 * 1000 }), opts),
    e => e.reason === 'expired');
});

test('rejects a certificate URL outside apple.com', async () => {
  for (const bad of ['http://static.gc.apple.com/x.cer', 'https://evil.com/x.cer',
    'https://apple.com.evil.com/x.cer', 'https://evilapple.com/x.cer', 'https://u:p@gc.apple.com/x.cer']) {
    assert.equal(isApplePublicKeyUrl(bad), false, bad);
  }
  assert.equal(isApplePublicKeyUrl(URL_OK), true);
  await assert.rejects(verifyIdentity({ ...signed(), publicKeyUrl: 'https://evil.com/x.cer' }, opts), /Apple URL/);
});

test('rejects a certificate not issued to Apple, or out of date', async () => {
  await assert.rejects(verifyIdentity(signed(), { ...opts, loadCert: async () => ({ ...appleCert, subject: 'O=Evil Inc.\nCN=x' }) }),
    /not issued to Apple/);
  await assert.rejects(verifyIdentity(signed(), { ...opts, loadCert: async () => ({ ...appleCert, validTo: 'May 27 23:59:59 2025 GMT' }) }),
    /not currently valid/);
});

test('rejects missing fields', async () => {
  await assert.rejects(verifyIdentity({ ...signed(), salt: '' }, opts), /Missing or malformed/);
  await assert.rejects(verifyIdentity({ ...signed(), timestamp: 'soon' }, opts), /Missing or malformed/);
});

// ── handlers, with the database and the verifier stubbed ────────────────────
const db = { users: [], nextId: 500 };
const fakeDb = {
  query: async (sql, params) => {
    if (/SELECT id, username FROM users WHERE gamecenter_player_id = \?/.test(sql)
        || /SELECT id FROM users WHERE gamecenter_player_id = \?/.test(sql)) {
      return [db.users.filter(u => u.gc === params[0])];
    }
    if (/SELECT id FROM users WHERE username = \?/.test(sql)) return [db.users.filter(u => u.username === params[0])];
    if (/^INSERT INTO users/.test(sql)) {
      const id = db.nextId++;
      db.users.push({ id, username: params[0], email: params[1], gc: params[2], credits: 1000, avatar: null });
      return [{ insertId: id }];
    }
    if (/SELECT credits, avatar FROM users WHERE id = \?/.test(sql)) return [db.users.filter(u => u.id === params[0])];
    if (/UPDATE users SET gamecenter_player_id = \?/.test(sql)) {
      const u = db.users.find(x => x.id === params[1] && !x.gc);
      if (u) u.gc = params[0];
      return [{ affectedRows: u ? 1 : 0 }];
    }
    if (/SELECT id FROM users WHERE id = \?/.test(sql)) return [db.users.filter(u => u.id === params[0])];
    throw new Error(`unexpected query: ${sql}`);
  },
};
require.cache[path.resolve(__dirname, '../config/database.js')] = { exports: fakeDb };
const gcPath = path.resolve(__dirname, '../utils/gamecenter.js');
const realGc = require(gcPath);
require.cache[gcPath].exports = {
  ...realGc,
  verifyIdentity: (body) => realGc.verifyIdentity(body, opts),
};
const authApi = require('../controllers/api/authApi');

function call(handler, body, user) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); },
    };
    handler({ body, user }, res);
  });
}

test('/auth/gamecenter creates an account, then recovers it', async () => {
  db.users = [];
  const first = await call(authApi.gamecenterAuth, { ...signed(), displayName: 'Ace' });
  assert.equal(first.status, 200);
  assert.equal(first.body.recovered, false);
  assert.equal(first.body.user.username, 'Ace');
  assert.ok(first.body.accessToken && first.body.refreshToken);
  assert.equal(db.users[0].gc, 'T:_abc123');

  const again = await call(authApi.gamecenterAuth, signed());
  assert.equal(again.body.recovered, true);
  assert.equal(again.body.user.id, first.body.user.id);
  assert.equal(db.users.length, 1);
});

test('/auth/gamecenter rejects a forged player with 401', async () => {
  const r = await call(authApi.gamecenterAuth, { ...signed(), playerId: 'T:_victim' });
  assert.equal(r.status, 401);
});

test('/auth/gamecenter/link binds a signed-in account once, never steals', async () => {
  db.users = [{ id: 1, username: 'anon', gc: null }, { id: 2, username: 'other', gc: 'T:_taken' }];
  const ok = await call(authApi.gamecenterLink, signed(), { id: 1 });
  assert.deepEqual([ok.status, ok.body.linked], [200, true]);
  assert.equal(db.users[0].gc, 'T:_abc123');

  const repeat = await call(authApi.gamecenterLink, signed(), { id: 1 });
  assert.equal(repeat.status, 200);

  const stolen = await call(authApi.gamecenterLink, signed({ playerId: 'T:_taken' }), { id: 1 });
  assert.equal(stolen.status, 409);
  assert.equal(db.users[1].gc, 'T:_taken');
  assert.equal(db.users[0].gc, 'T:_abc123');
});
