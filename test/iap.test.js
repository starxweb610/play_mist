// In-app purchases: controllers/api/iapApi.js and utils/googlePlay.js.
// The database is an in-memory stub and Google is never called: the Play
// functions are replaced per test, and the googlePlay tests stub fetch.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// ── in-memory database ───────────────────────────────────────────────────────
const state = {};
const reset = () => {
  state.users = { 3: { credits: 100, remove_ads: 0 }, 4: { credits: 50, remove_ads: 0 } };
  state.purchases = []; // { user_id, product_id, token_hash, finished_at, ... }
  state.tx = [];
  state.failInsertOnce = null;
};

const run = (sql, params) => {
  if (/^SELECT user_id, product_id, finished_at FROM iap_purchases WHERE token_hash/.test(sql)) {
    return [state.purchases.filter((p) => p.token_hash === params[0])];
  }
  if (/^SELECT credits, remove_ads FROM users WHERE id/.test(sql)) {
    const u = state.users[params[0]];
    return [u ? [{ ...u }] : []];
  }
  if (/^INSERT INTO iap_purchases/.test(sql)) {
    if (state.failInsertOnce) { const e = state.failInsertOnce; state.failInsertOnce = null; throw e; }
    const [user_id, product_id, kind, token_hash, purchase_token, order_id, quantity, energy] = params;
    if (state.purchases.some((p) => p.token_hash === token_hash)) {
      throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
    }
    state.purchases.push({ user_id, product_id, kind, token_hash, purchase_token, order_id, quantity, energy, finished_at: null });
    return [{ insertId: state.purchases.length }];
  }
  if (/^INSERT INTO credit_transactions/.test(sql)) {
    assert.match(sql, /'purchase'/);
    state.tx.push({ user_id: params[0], credits_used: params[1] });
    return [{ insertId: state.tx.length }];
  }
  if (/^UPDATE users SET credits = COALESCE\(credits, 0\) \+ \? WHERE id/.test(sql)) {
    state.users[params[1]].credits += params[0];
    return [{ affectedRows: 1 }];
  }
  if (/^UPDATE users SET remove_ads = 1 WHERE id/.test(sql)) {
    state.users[params[0]].remove_ads = 1;
    return [{ affectedRows: 1 }];
  }
  if (/^UPDATE iap_purchases SET finished_at = NOW\(\) WHERE token_hash/.test(sql)) {
    state.purchases.filter((p) => p.token_hash === params[0]).forEach((p) => { p.finished_at = new Date(); });
    return [{ affectedRows: 1 }];
  }
  throw new Error(`unexpected query: ${sql}`);
};

// Transactions are applied to a copy and swapped in on commit, so a rollback
// really leaves nothing behind.
require.cache[path.resolve(__dirname, '../config/database.js')] = {
  exports: {
    query: async (sql, params) => run(sql.trim(), params),
    getConnection: async () => {
      let saved;
      return {
        beginTransaction: async () => { saved = JSON.parse(JSON.stringify({ u: state.users, p: state.purchases, t: state.tx })); },
        query: async (sql, params) => run(sql.trim(), params),
        commit: async () => { saved = null; },
        rollback: async () => { if (saved) { state.users = saved.u; state.purchases = saved.p; state.tx = saved.t; } },
        release: () => {},
      };
    },
  },
};

const play = require('../utils/googlePlay');
const iapApi = require('../controllers/api/iapApi');

// ── fake Google ──────────────────────────────────────────────────────────────
let google;
const purchased = (extra = {}) => ({
  purchaseState: 0, consumptionState: 0, acknowledgementState: 0,
  orderId: 'GPA.1234', quantity: 1, purchaseTimeMillis: '1766000000000', ...extra,
});
const fakeGoogle = (purchase) => {
  google = { purchase, gets: 0, consumed: [], acknowledged: [], failFinish: false };
  play.getProductPurchase = async () => {
    google.gets += 1;
    if (google.purchase instanceof Error) throw google.purchase;
    return google.purchase;
  };
  play.consumeProductPurchase = async (id, tok) => {
    if (google.failFinish) throw new play.PlayError('google', 'boom', 500);
    google.consumed.push(tok);
    google.purchase = { ...google.purchase, consumptionState: 1, acknowledgementState: 1 };
  };
  play.acknowledgeProductPurchase = async (id, tok) => {
    if (google.failFinish) throw new play.PlayError('google', 'boom', 500);
    google.acknowledged.push(tok);
    google.purchase = { ...google.purchase, acknowledgementState: 1 };
  };
};

const verify = (body, userId = 3) => new Promise((resolve) => {
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(payload) { resolve({ status: this.statusCode, body: payload }); },
  };
  iapApi.verifyPurchase({ body, user: { id: userId } }, res);
});

test.beforeEach(() => reset());

test('the catalogue lists every pack with its Energy, and Remove Ads', () => {
  let out;
  iapApi.getProducts({}, { json: (b) => { out = b; } });
  const ids = out.products.map((p) => p.productId);
  assert.deepEqual(ids, ['energy_pack_small', 'energy_pack_medium', 'energy_pack_large', 'remove_ads']);
  assert.ok(out.products.filter((p) => p.kind === 'energy').every((p) => p.energy > 0));
  assert.equal(out.products.find((p) => p.productId === 'remove_ads').energy, undefined);
});

test('a paid Energy pack is credited once, logged and consumed', async () => {
  fakeGoogle(purchased());
  const r = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok-1' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'credited');
  assert.equal(r.body.energyAdded, 500);
  assert.equal(r.body.credits, 600);
  assert.deepEqual(state.tx, [{ user_id: 3, credits_used: -500 }]);
  assert.deepEqual(google.consumed, ['tok-1']);
  assert.ok(state.purchases[0].finished_at);
  assert.notEqual(state.purchases[0].token_hash, 'tok-1'); // stored hashed for the unique key
});

test('sending the same token again never credits twice', async () => {
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_small', purchaseToken: 'tok-1' });
  const again = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok-1' });
  assert.equal(again.status, 200);
  assert.equal(again.body.status, 'already_credited');
  assert.equal(again.body.energyAdded, 0);
  assert.equal(state.users[3].credits, 600);
  assert.equal(state.tx.length, 1);
});

test('a racing duplicate insert is reported as already credited, with nothing granted', async () => {
  fakeGoogle(purchased());
  state.failInsertOnce = Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
  const r = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok-1' });
  assert.equal(r.body.status, 'already_credited');
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.tx.length, 0);
});

test('if consuming fails, the grant stands and the next verify finishes it', async () => {
  fakeGoogle(purchased());
  google.failFinish = true;
  const r = await verify({ productId: 'energy_pack_medium', purchaseToken: 'tok-2' });
  assert.equal(r.body.status, 'credited');
  assert.equal(state.users[3].credits, 1600);
  assert.equal(state.purchases[0].finished_at, null);

  google.failFinish = false;
  const again = await verify({ productId: 'energy_pack_medium', purchaseToken: 'tok-2' });
  assert.equal(again.body.status, 'already_credited');
  assert.deepEqual(google.consumed, ['tok-2']);
  assert.ok(state.purchases[0].finished_at);
  assert.equal(state.users[3].credits, 1600);
});

test('a token Google does not know is refused and nothing is granted', async () => {
  fakeGoogle(new play.PlayError('invalid_token', 'not found', 404));
  const r = await verify({ productId: 'energy_pack_large', purchaseToken: 'forged' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_purchase');
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.purchases.length, 0);
});

test('missing Play credentials give 503, not a grant', async () => {
  fakeGoogle(new play.PlayError('config', 'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH not set'));
  const r = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok' });
  assert.equal(r.status, 503);
  assert.equal(state.users[3].credits, 100);
});

test('pending and cancelled purchases grant nothing', async () => {
  fakeGoogle(purchased({ purchaseState: 2 }));
  const p = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok-p' });
  assert.equal(p.status, 202);
  assert.equal(p.body.status, 'pending');

  fakeGoogle(purchased({ purchaseState: 1 }));
  const c = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok-c' });
  assert.equal(c.status, 400);
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.purchases.length, 0);
});

test('a purchase made for another account is refused', async () => {
  fakeGoogle(purchased({ obfuscatedExternalAccountId: '4' }));
  const r = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok' }, 3);
  assert.equal(r.status, 403);
  assert.equal(state.users[3].credits, 100);

  fakeGoogle(purchased({ obfuscatedExternalAccountId: '3' }));
  const ok = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok' }, 3);
  assert.equal(ok.body.status, 'credited');
});

test('an Energy token already credited to one account cannot be claimed by another', async () => {
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_small', purchaseToken: 'tok' }, 3);
  const r = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok' }, 4);
  assert.equal(r.status, 409);
  assert.equal(state.users[4].credits, 50);
});

test('a consumed token we never saw is not credited', async () => {
  fakeGoogle(purchased({ consumptionState: 1 }));
  const r = await verify({ productId: 'energy_pack_small', purchaseToken: 'tok' });
  assert.equal(r.status, 409);
  assert.equal(state.users[3].credits, 100);
});

test('Remove Ads is granted and acknowledged (not consumed), with no Energy', async () => {
  fakeGoogle(purchased());
  const r = await verify({ productId: 'remove_ads', purchaseToken: 'ra' });
  assert.equal(r.body.status, 'credited');
  assert.equal(r.body.removeAds, true);
  assert.equal(r.body.energyAdded, 0);
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.tx.length, 0);
  assert.deepEqual(google.acknowledged, ['ra']);
  assert.deepEqual(google.consumed, []);
});

test('Remove Ads restores onto a new account for the same Play purchase', async () => {
  fakeGoogle(purchased());
  await verify({ productId: 'remove_ads', purchaseToken: 'ra' }, 3);
  const r = await verify({ productId: 'remove_ads', purchaseToken: 'ra' }, 4);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'restored');
  assert.equal(state.users[4].remove_ads, 1);
  assert.equal(state.purchases.length, 1);
});

test('unknown products, bad tokens and a product swap are refused before Google is asked', async () => {
  fakeGoogle(purchased());
  assert.equal((await verify({ productId: 'energy_pack_huge', purchaseToken: 't' })).body.error, 'unknown_product');
  assert.equal((await verify({ productId: 'toString', purchaseToken: 't' })).body.error, 'unknown_product');
  assert.equal((await verify({ productId: 'energy_pack_small', purchaseToken: '' })).body.error, 'invalid_token');
  assert.equal((await verify({ productId: 'energy_pack_small', purchaseToken: 'x'.repeat(1001) })).body.error, 'invalid_token');
  assert.equal(google.gets, 0);

  await verify({ productId: 'energy_pack_small', purchaseToken: 't' });
  const swap = await verify({ productId: 'energy_pack_large', purchaseToken: 't' });
  assert.equal(swap.body.error, 'product_mismatch');
  assert.equal(state.users[3].credits, 600);
});

// ── utils/googlePlay.js against a stubbed fetch ──────────────────────────────
test('googlePlay signs a service-account JWT and calls the purchase endpoints', async (t) => {
  // The controller tests above replaced these functions; load a fresh copy.
  delete require.cache[require.resolve('../utils/googlePlay')];
  const freshPlay = require('../utils/googlePlay');

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iap-'));
  const keyPath = path.join(dir, 'sa.json');
  fs.writeFileSync(keyPath, JSON.stringify({
    client_email: 'play@test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }));
  process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH = keyPath;
  delete process.env.GOOGLE_PLAY_PACKAGE_NAME;

  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url === 'https://oauth2.googleapis.com/token') {
      const assertion = new URLSearchParams(opts.body).get('assertion');
      const claims = jwt.verify(assertion, publicKey, { algorithms: ['RS256'] });
      assert.equal(claims.iss, 'play@test.iam.gserviceaccount.com');
      assert.equal(claims.scope, 'https://www.googleapis.com/auth/androidpublisher');
      return { ok: true, status: 200, json: async () => ({ access_token: 'AT', expires_in: 3600 }) };
    }
    if (url.endsWith('/tokens/bad%2Ftoken')) {
      return { ok: false, status: 404, json: async () => ({ error: { message: 'not found' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ purchaseState: 0 }) };
  };
  t.after(() => {
    global.fetch = realFetch;
    delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  freshPlay._reset();
  assert.deepEqual(await freshPlay.getProductPurchase('energy_pack_small', 'abc'), { purchaseState: 0 });
  await freshPlay.consumeProductPurchase('energy_pack_small', 'abc');
  await freshPlay.acknowledgeProductPurchase('remove_ads', 'abc');

  const api = calls.filter((c) => c.url.startsWith('https://androidpublisher'));
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.playmist.app/purchases/products';
  assert.equal(api[0].url, `${base}/energy_pack_small/tokens/abc`);
  assert.equal(api[0].opts.method, 'GET');
  assert.equal(api[1].url, `${base}/energy_pack_small/tokens/abc:consume`);
  assert.equal(api[2].url, `${base}/remove_ads/tokens/abc:acknowledge`);
  assert.ok(api.every((c) => c.opts.headers.Authorization === 'Bearer AT'));
  // The access token is cached: one token request for all three calls.
  assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 1);

  await assert.rejects(freshPlay.getProductPurchase('energy_pack_small', 'bad/token'),
    (err) => err instanceof freshPlay.PlayError && err.reason === 'invalid_token');
});

test('googlePlay without a service account is a config error', async () => {
  delete require.cache[require.resolve('../utils/googlePlay')];
  const freshPlay = require('../utils/googlePlay');
  delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH;
  await assert.rejects(freshPlay.getProductPurchase('energy_pack_small', 'abc'),
    (err) => err.reason === 'config');
});
