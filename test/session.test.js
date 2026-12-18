// Session lifetime: refresh tokens last 90 days and every /auth/refresh hands
// out a new one, so an active player's session never runs out. The database
// is stubbed through the require cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const jwt = require('jsonwebtoken');

const users = new Map([[7, { id: 7 }]]);
require.cache[path.resolve(__dirname, '../config/database.js')] = {
  exports: {
    query: async (sql, params) => {
      if (/SELECT id FROM users WHERE id = \?/.test(sql)) return [users.has(params[0]) ? [users.get(params[0])] : []];
      throw new Error(`unexpected query: ${sql}`);
    },
  },
};
const authApi = require('../controllers/api/authApi');
const refreshSecret = process.env.JWT_REFRESH_SECRET || 'playmist_jwt_refresh_secret_123';
const DAY_S = 24 * 60 * 60;

function call(handler, body) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); },
    };
    handler({ body }, res);
  });
}

test('/auth/refresh returns a new 90-day refresh token with the access token', async () => {
  const old = jwt.sign({ id: 7, username: 'ace' }, refreshSecret, { expiresIn: '7d' });
  const r = await call(authApi.refresh, { refreshToken: old });
  assert.equal(r.status, 200);
  assert.ok(r.body.accessToken);
  const renewed = jwt.verify(r.body.refreshToken, refreshSecret);
  assert.equal(renewed.id, 7);
  assert.equal(renewed.username, 'ace');
  const lifetimeDays = (renewed.exp - renewed.iat) / DAY_S;
  assert.equal(lifetimeDays, 90);
});

test('/auth/refresh still rejects a deleted account and an expired token', async () => {
  const gone = jwt.sign({ id: 99, username: 'gone' }, refreshSecret, { expiresIn: '90d' });
  assert.equal((await call(authApi.refresh, { refreshToken: gone })).status, 403);
  const expired = jwt.sign({ id: 7, username: 'ace', exp: Math.floor(Date.now() / 1000) - 10 }, refreshSecret);
  assert.equal((await call(authApi.refresh, { refreshToken: expired })).status, 403);
});
