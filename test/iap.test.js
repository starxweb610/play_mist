// In-app purchases: controllers/api/iapApi.js (verify), utils/iapRefunds.js
// (refund sweep) and utils/googlePlay.js. The database is an in-memory stub
// and Google is never called: the Play functions are replaced per test, and
// the googlePlay tests stub fetch.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// ── in-memory database ───────────────────────────────────────────────────────
const DAY = 24 * 60 * 60 * 1000;
const state = {};
const reset = () => {
  state.users = {
    3: { credits: 100, ads_free_until: null },
    4: { credits: 50, ads_free_until: null },
  };
  state.purchases = []; // rows of iap_purchases
  state.tx = [];        // rows of credit_transactions
  state.failInsertOnce = null;
};

const SQL = (re) => (sql) => re.test(sql.replace(/\s+/g, ' ').trim());
const is = {
  findPurchase: SQL(/^SELECT user_id, product_id, finished_at FROM iap_purchases WHERE token_hash = \?$/),
  lockPurchase: SQL(/^SELECT id, user_id, energy, ad_free_days, refunded_at FROM iap_purchases WHERE token_hash = \? FOR UPDATE$/),
  userState: SQL(/^SELECT credits, ads_free_until, \(ads_free_until IS NOT NULL AND ads_free_until > NOW\(\)\) AS ads_free_active FROM users WHERE id = \?$/),
  lockUser: SQL(/^SELECT credits FROM users WHERE id = \? FOR UPDATE$/),
  insertPurchase: SQL(/^INSERT INTO iap_purchases/),
  insertTx: SQL(/^INSERT INTO credit_transactions \(user_id, game_id, credits_used, source\) VALUES \(\?, NULL, \?, '(purchase|refund)'\)$/),
  addCredits: SQL(/^UPDATE users SET credits = COALESCE\(credits, 0\) \+ \? WHERE id = \?$/),
  takeCredits: SQL(/^UPDATE users SET credits = credits - \? WHERE id = \?$/),
  addAdFree: SQL(/^UPDATE users SET ads_free_until = DATE_ADD\(GREATEST\(COALESCE\(ads_free_until, NOW\(\)\), NOW\(\)\), INTERVAL \? DAY\) WHERE id = \?$/),
  cutAdFree: SQL(/^UPDATE users SET ads_free_until = CASE WHEN DATE_SUB\(ads_free_until, INTERVAL \? DAY\) > NOW\(\) THEN DATE_SUB\(ads_free_until, INTERVAL \? DAY\) ELSE NULL END WHERE id = \? AND ads_free_until IS NOT NULL$/),
  finish: SQL(/^UPDATE iap_purchases SET finished_at = NOW\(\) WHERE token_hash = \?$/),
  recentOrders: SQL(/^SELECT order_id FROM iap_purchases WHERE refunded_at IS NULL AND order_id IS NOT NULL AND created_at >= NOW\(\) - INTERVAL \? DAY$/),
  markRefunded: SQL(/^UPDATE iap_purchases SET refunded_at = NOW\(\), refund_energy_taken = \? WHERE id = \?$/),
};

const run = (sql, params) => {
  if (is.recentOrders(sql)) {
    assert.equal(params[0], 90);
    return [state.purchases.filter((p) => !p.refunded_at && p.order_id).map((p) => ({ order_id: p.order_id }))];
  }
  if (is.findPurchase(sql)) return [state.purchases.filter((p) => p.token_hash === params[0])];
  if (is.lockPurchase(sql)) return [state.purchases.filter((p) => p.token_hash === params[0])];
  if (is.userState(sql)) {
    const u = state.users[params[0]];
    if (!u) return [[]];
    const until = u.ads_free_until ? new Date(u.ads_free_until) : null;
    return [[{ ...u, ads_free_until: until, ads_free_active: until && until > new Date() ? 1 : 0 }]];
  }
  if (is.lockUser(sql)) {
    const u = state.users[params[0]];
    return [u ? [{ credits: u.credits }] : []];
  }
  if (is.insertPurchase(sql)) {
    if (state.failInsertOnce) { const e = state.failInsertOnce; state.failInsertOnce = null; throw e; }
    const [user_id, product_id, token_hash, purchase_token, order_id, quantity, energy, ad_free_days] = params;
    if (state.purchases.some((p) => p.token_hash === token_hash)) {
      throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
    }
    state.purchases.push({
      id: state.purchases.length + 1, user_id, product_id, token_hash, purchase_token, order_id,
      quantity, energy, ad_free_days, finished_at: null, refunded_at: null, refund_energy_taken: null,
    });
    return [{ insertId: state.purchases.length }];
  }
  if (is.insertTx(sql)) {
    state.tx.push({ user_id: params[0], credits_used: params[1], source: sql.match(/'(\w+)'\)/)[1] });
    return [{ insertId: state.tx.length }];
  }
  if (is.addCredits(sql)) { state.users[params[1]].credits += params[0]; return [{ affectedRows: 1 }]; }
  if (is.takeCredits(sql)) { state.users[params[1]].credits -= params[0]; return [{ affectedRows: 1 }]; }
  if (is.addAdFree(sql)) {
    const u = state.users[params[1]];
    const now = Date.now();
    const cur = u.ads_free_until ? new Date(u.ads_free_until).getTime() : 0;
    u.ads_free_until = new Date(Math.max(cur, now) + params[0] * DAY).toISOString();
    return [{ affectedRows: 1 }];
  }
  if (is.cutAdFree(sql)) {
    const u = state.users[params[2]];
    if (u.ads_free_until) {
      const cut = new Date(u.ads_free_until).getTime() - params[0] * DAY;
      u.ads_free_until = cut > Date.now() ? new Date(cut).toISOString() : null;
    }
    return [{ affectedRows: 1 }];
  }
  if (is.finish(sql)) {
    state.purchases.filter((p) => p.token_hash === params[0]).forEach((p) => { p.finished_at = new Date(); });
    return [{ affectedRows: 1 }];
  }
  if (is.markRefunded(sql)) {
    const p = state.purchases.find((x) => x.id === params[1]);
    p.refunded_at = new Date();
    p.refund_energy_taken = params[0];
    return [{ affectedRows: 1 }];
  }
  throw new Error(`unexpected query: ${sql}`);
};

// Transactions are applied to a copy and swapped in on commit, so a rollback
// really leaves nothing behind.
require.cache[path.resolve(__dirname, '../config/database.js')] = {
  exports: {
    query: async (sql, params) => run(sql, params),
    getConnection: async () => {
      let saved;
      return {
        beginTransaction: async () => { saved = JSON.parse(JSON.stringify({ u: state.users, p: state.purchases, t: state.tx })); },
        query: async (sql, params) => run(sql, params),
        commit: async () => { saved = null; },
        rollback: async () => { if (saved) { state.users = saved.u; state.purchases = saved.p; state.tx = saved.t; } },
        release: () => {},
      };
    },
  },
};

const play = require('../utils/googlePlay');
const iapApi = require('../controllers/api/iapApi');
const refunds = require('../utils/iapRefunds');

// ── fake Google ──────────────────────────────────────────────────────────────
let google;
const purchased = (extra = {}) => ({
  purchaseState: 0, consumptionState: 0, acknowledgementState: 0,
  orderId: 'GPA.1234', quantity: 1, purchaseTimeMillis: '1766000000000', ...extra,
});
const fakeGoogle = (purchase) => {
  google = { purchase, gets: 0, consumed: [], failFinish: false, voided: [], voidedCalls: [], orderStates: {}, batchCalls: [] };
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
  fakeBatchGet();
  // Two pages, to prove the sweep follows nextPageToken.
  play.listVoidedPurchases = async (opts) => {
    google.voidedCalls.push(opts);
    if (google.voided instanceof Error) throw google.voided;
    const half = Math.ceil(google.voided.length / 2);
    return opts.pageToken
      ? { voidedPurchases: google.voided.slice(half), nextPageToken: null }
      : { voidedPurchases: google.voided.slice(0, half), nextPageToken: google.voided.length > 1 ? 'p2' : null };
  };
};
// Source 2: what orders.batchGet says. orderStates: orderId → state.
const fakeBatchGet = () => {
  play.batchGetOrders = async (ids) => {
    google.batchCalls.push(ids);
    return ids.map((id) => {
      const p = state.purchases.find((x) => x.order_id === id);
      return { orderId: id, state: google.orderStates[id] || 'PROCESSED', purchaseToken: p?.purchase_token };
    });
  };
};
const refundedByGoogle = (...tokens) => {
  google.voided = tokens.map((t, i) => ({ purchaseToken: t, orderId: `GPA.R${i}`, voidedTimeMillis: String(Date.now()) }));
};

const verify = (body, userId = 3) => new Promise((resolve) => {
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(payload) { resolve({ status: this.statusCode, body: payload }); },
  };
  iapApi.verifyPurchase({ body, user: { id: userId } }, res);
});

const quiet = (t) => { t.mock.method(console, 'log', () => {}); t.mock.method(console, 'warn', () => {}); t.mock.method(console, 'error', () => {}); };

test.beforeEach(() => reset());

// ── catalogue ────────────────────────────────────────────────────────────────
test('the catalogue is the five Energy packs, ₹99+ with 30 ad-free days, and nothing else', () => {
  let out;
  iapApi.getProducts({}, { json: (b) => { out = b; } });
  assert.deepEqual(out.products.map((p) => p.productId),
    ['energy_pack_1', 'energy_pack_2', 'energy_pack_3', 'energy_pack_4', 'energy_pack_5']);
  assert.deepEqual(out.products.map((p) => p.energy), [500, 2750, 6000, 16000, 35000]);
  assert.deepEqual(out.products.map((p) => p.adFreeDays ?? 0), [0, 0, 30, 30, 30]);
});

// ── verify ───────────────────────────────────────────────────────────────────
test('a paid Energy pack is credited once, logged and consumed', async () => {
  fakeGoogle(purchased());
  const r = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok-1' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'credited');
  assert.equal(r.body.energyAdded, 500);
  assert.equal(r.body.credits, 600);
  assert.equal(r.body.adFree, false);
  assert.equal(r.body.removeAds, undefined);
  assert.deepEqual(state.tx, [{ user_id: 3, credits_used: -500, source: 'purchase' }]);
  assert.deepEqual(google.consumed, ['tok-1']);
  assert.ok(state.purchases[0].finished_at);
  assert.notEqual(state.purchases[0].token_hash, 'tok-1'); // stored hashed for the unique key
});

test('sending the same token again never credits twice', async () => {
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_1', purchaseToken: 'tok-1' });
  const again = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok-1' });
  assert.equal(again.status, 200);
  assert.equal(again.body.status, 'already_credited');
  assert.equal(again.body.energyAdded, 0);
  assert.equal(state.users[3].credits, 600);
  assert.equal(state.tx.length, 1);
});

test('a racing duplicate insert is reported as already credited, with nothing granted', async () => {
  fakeGoogle(purchased());
  state.failInsertOnce = Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
  const r = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok-1' });
  assert.equal(r.body.status, 'already_credited');
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.tx.length, 0);
});

test('if consuming fails, the grant stands and the next verify finishes it', async () => {
  fakeGoogle(purchased());
  google.failFinish = true;
  const r = await verify({ productId: 'energy_pack_2', purchaseToken: 'tok-2' });
  assert.equal(r.body.status, 'credited');
  assert.equal(state.users[3].credits, 2850);
  assert.equal(state.purchases[0].finished_at, null);

  google.failFinish = false;
  const again = await verify({ productId: 'energy_pack_2', purchaseToken: 'tok-2' });
  assert.equal(again.body.status, 'already_credited');
  assert.deepEqual(google.consumed, ['tok-2']);
  assert.ok(state.purchases[0].finished_at);
  assert.equal(state.users[3].credits, 2850);
});

test('a token Google does not know is refused and nothing is granted', async (t) => {
  quiet(t);
  fakeGoogle(new play.PlayError('invalid_token', 'not found', 404));
  const r = await verify({ productId: 'energy_pack_3', purchaseToken: 'forged' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_purchase');
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.purchases.length, 0);
});

test('missing Play credentials give 503, not a grant', async (t) => {
  quiet(t);
  fakeGoogle(new play.PlayError('config', 'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH not set'));
  const r = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok' });
  assert.equal(r.status, 503);
  assert.equal(state.users[3].credits, 100);
});

test('pending and cancelled purchases grant nothing', async () => {
  fakeGoogle(purchased({ purchaseState: 2 }));
  const p = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok-p' });
  assert.equal(p.status, 202);
  assert.equal(p.body.status, 'pending');

  fakeGoogle(purchased({ purchaseState: 1 }));
  const c = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok-c' });
  assert.equal(c.status, 400);
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.purchases.length, 0);
});

test('a purchase made for another account is refused', async () => {
  fakeGoogle(purchased({ obfuscatedExternalAccountId: '4' }));
  const r = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok' }, 3);
  assert.equal(r.status, 403);
  assert.equal(state.users[3].credits, 100);

  fakeGoogle(purchased({ obfuscatedExternalAccountId: '3' }));
  const ok = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok' }, 3);
  assert.equal(ok.body.status, 'credited');
});

test('a token already credited to one account cannot be claimed by another', async () => {
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_1', purchaseToken: 'tok' }, 3);
  const r = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok' }, 4);
  assert.equal(r.status, 409);
  assert.equal(state.users[4].credits, 50);
});

test('a consumed token we never saw is not credited', async () => {
  fakeGoogle(purchased({ consumptionState: 1 }));
  const r = await verify({ productId: 'energy_pack_1', purchaseToken: 'tok' });
  assert.equal(r.status, 409);
  assert.equal(state.users[3].credits, 100);
});

test('unknown products (Remove Ads included), bad tokens and a product swap are refused before Google is asked', async () => {
  fakeGoogle(purchased());
  assert.equal((await verify({ productId: 'remove_ads', purchaseToken: 't' })).body.error, 'unknown_product');
  assert.equal((await verify({ productId: 'energy_pack_99', purchaseToken: 't' })).body.error, 'unknown_product');
  assert.equal((await verify({ productId: 'toString', purchaseToken: 't' })).body.error, 'unknown_product');
  assert.equal((await verify({ productId: 'energy_pack_1', purchaseToken: '' })).body.error, 'invalid_token');
  assert.equal((await verify({ productId: 'energy_pack_1', purchaseToken: 'x'.repeat(1001) })).body.error, 'invalid_token');
  assert.equal(google.gets, 0);

  await verify({ productId: 'energy_pack_1', purchaseToken: 't' });
  const swap = await verify({ productId: 'energy_pack_3', purchaseToken: 't' });
  assert.equal(swap.body.error, 'product_mismatch');
  assert.equal(state.users[3].credits, 600);
});

// ── ad-free time ─────────────────────────────────────────────────────────────
test('the small packs grant Energy only, no ad-free time', async () => {
  fakeGoogle(purchased());
  const r = await verify({ productId: 'energy_pack_2', purchaseToken: 'small' });
  assert.equal(r.body.adFree, false);
  assert.equal(r.body.adsFreeUntil, null);
  assert.equal(state.purchases[0].ad_free_days, 0);
});

test('a ₹99+ pack turns ads off for 30 days, and a second one adds 30 more', async () => {
  fakeGoogle(purchased());
  const r = await verify({ productId: 'energy_pack_3', purchaseToken: 'big-1' });
  assert.equal(r.body.energyAdded, 6000);
  assert.equal(r.body.adFree, true);
  const first = new Date(r.body.adsFreeUntil).getTime();
  assert.ok(Math.abs(first - (Date.now() + 30 * DAY)) < 5000);
  assert.equal(state.purchases[0].ad_free_days, 30);
  assert.deepEqual(google.consumed, ['big-1']);

  fakeGoogle(purchased());
  const again = await verify({ productId: 'energy_pack_5', purchaseToken: 'big-2' });
  const second = new Date(again.body.adsFreeUntil).getTime();
  assert.ok(Math.abs(second - (first + 30 * DAY)) < 5000);
  assert.equal(state.users[3].credits, 100 + 6000 + 35000);
});

test('expired ad-free time starts again from now, not from the old date', async () => {
  state.users[3].ads_free_until = new Date(Date.now() - 10 * DAY).toISOString();
  fakeGoogle(purchased());
  const r = await verify({ productId: 'energy_pack_4', purchaseToken: 'big-3' });
  assert.ok(Math.abs(new Date(r.body.adsFreeUntil).getTime() - (Date.now() + 30 * DAY)) < 5000);
});

test('replaying a ₹99+ token adds no more ad-free time', async () => {
  fakeGoogle(purchased());
  const r = await verify({ productId: 'energy_pack_3', purchaseToken: 'big-4' });
  const again = await verify({ productId: 'energy_pack_3', purchaseToken: 'big-4' });
  assert.equal(again.body.status, 'already_credited');
  assert.equal(new Date(again.body.adsFreeUntil).getTime(), new Date(r.body.adsFreeUntil).getTime());
});

// ── refunds ──────────────────────────────────────────────────────────────────
test('refund of an unspent ₹99 pack: all 6,000 Energy back and ads on again', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_3', purchaseToken: 'r1' });
  assert.equal(state.users[3].credits, 6100);

  refundedByGoogle('r1');
  const counts = await refunds.sweepRefunds();
  assert.equal(counts.refunded, 1);
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.users[3].ads_free_until, null);
  assert.deepEqual(state.tx.at(-1), { user_id: 3, credits_used: 6000, source: 'refund' });
  assert.equal(state.purchases[0].refund_energy_taken, 6000);
  assert.ok(state.purchases[0].refunded_at);
});

test('refund after playing: takes what is left, never below 0, and ads come back', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_3', purchaseToken: 'r2' });
  state.users[3].credits = 1200; // played and spent 4,900

  refundedByGoogle('r2');
  await refunds.sweepRefunds();
  assert.equal(state.users[3].credits, 0);
  assert.equal(state.users[3].ads_free_until, null);
  assert.equal(state.purchases[0].refund_energy_taken, 1200);
  assert.deepEqual(state.tx.at(-1), { user_id: 3, credits_used: 1200, source: 'refund' });
});

test('refund when everything was spent: nothing to take, no ledger row, still marked', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_1', purchaseToken: 'r3' });
  state.users[3].credits = 0;
  const txBefore = state.tx.length;

  refundedByGoogle('r3');
  await refunds.sweepRefunds();
  assert.equal(state.users[3].credits, 0);
  assert.equal(state.tx.length, txBefore);
  assert.equal(state.purchases[0].refund_energy_taken, 0);
  assert.ok(state.purchases[0].refunded_at);
});

test('refunding one of two ₹99+ packs takes off its 30 days and keeps the other 30', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_3', purchaseToken: 'a' });
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_4', purchaseToken: 'b' });

  refundedByGoogle('b');
  await refunds.sweepRefunds();
  const left = new Date(state.users[3].ads_free_until).getTime();
  assert.ok(Math.abs(left - (Date.now() + 30 * DAY)) < 5000);
  assert.equal(state.users[3].credits, 100 + 6000);
});

test('Google listing the same refund again changes nothing', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_3', purchaseToken: 'r4' });
  refundedByGoogle('r4');
  await refunds.sweepRefunds();
  state.users[3].credits = 777;

  const counts = await refunds.sweepRefunds();
  assert.equal(counts.already, 1);
  assert.equal(counts.refunded, 0);
  assert.equal(state.users[3].credits, 777);
});

test('refunds of purchases we never credited, and of deleted accounts, are handled', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  await verify({ productId: 'energy_pack_1', purchaseToken: 'gone' });
  state.purchases[0].user_id = null; // account deleted since

  refundedByGoogle('never-seen', 'gone');
  const counts = await refunds.sweepRefunds();
  assert.equal(counts.unknown, 1);
  assert.equal(counts.refunded, 1);
  assert.ok(state.purchases[0].refunded_at);
  assert.equal(state.purchases[0].refund_energy_taken, 0);
});

test('the sweep reads every page of the last 30 days', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  for (const tok of ['p1', 'p2', 'p3']) {
    fakeGoogle(purchased());
    await verify({ productId: 'energy_pack_1', purchaseToken: tok });
  }
  refundedByGoogle('p1', 'p2', 'p3');
  const now = Date.now();
  const counts = await refunds.sweepRefunds({ now });
  assert.equal(counts.refunded, 3);
  assert.equal(google.voidedCalls.length, 2);
  assert.equal(google.voidedCalls[1].pageToken, 'p2');
  const window = now - google.voidedCalls[0].startTimeMillis;
  assert.ok(window <= 30 * DAY && window > 29 * DAY);
  assert.equal(state.users[3].credits, 100);
});

test('a sweep without Play access does nothing and does not throw', async (t) => {
  quiet(t);
  fakeGoogle(purchased());
  google.voided = new play.PlayError('config', 'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH not set');
  assert.equal(await refunds.sweepRefunds(), null);
});

test('a refund only the order state shows (not in the voided list) is still taken back', async (t) => {
  quiet(t);
  fakeGoogle(purchased({ orderId: 'GPA.R1' }));
  await verify({ productId: 'energy_pack_3', purchaseToken: 'via-order' });
  fakeGoogle(purchased({ orderId: 'GPA.KEEP' }));
  await verify({ productId: 'energy_pack_1', purchaseToken: 'kept' });
  assert.equal(state.users[3].credits, 6600);

  google.orderStates = { 'GPA.R1': 'REFUNDED' }; // GPA.KEEP stays PROCESSED
  const counts = await refunds.sweepRefunds();
  assert.equal(counts.refunded, 1);
  assert.equal(state.users[3].credits, 600);
  assert.equal(state.users[3].ads_free_until, null);
  assert.deepEqual(google.batchCalls, [['GPA.R1', 'GPA.KEEP']]);

  // Refunded orders are not asked about again.
  await refunds.sweepRefunds();
  assert.deepEqual(google.batchCalls.at(-1), ['GPA.KEEP']);
});

test('a refund in both the voided list and the order state is applied once', async (t) => {
  quiet(t);
  fakeGoogle(purchased({ orderId: 'GPA.BOTH' }));
  await verify({ productId: 'energy_pack_3', purchaseToken: 'both' });
  refundedByGoogle('both');
  google.orderStates = { 'GPA.BOTH': 'REFUNDED' };
  const counts = await refunds.sweepRefunds();
  assert.equal(counts.refunded, 1);
  assert.equal(state.users[3].credits, 100);
  assert.equal(state.tx.filter((x) => x.source === 'refund').length, 1);
});

test('cancelled orders are reversed; pending refunds and partial refunds are not', async (t) => {
  quiet(t);
  for (const [tok, id] of [['c', 'GPA.C'], ['pr', 'GPA.PR'], ['pa', 'GPA.PA']]) {
    fakeGoogle(purchased({ orderId: id }));
    await verify({ productId: 'energy_pack_1', purchaseToken: tok });
  }
  google.orderStates = { 'GPA.C': 'CANCELED', 'GPA.PR': 'PENDING_REFUND', 'GPA.PA': 'PARTIALLY_REFUNDED' };
  const counts = await refunds.sweepRefunds();
  assert.equal(counts.refunded, 1);
  assert.equal(state.users[3].credits, 100 + 1000);
});

test('order lookups go in batches of at most BATCH_GET_MAX', async (t) => {
  quiet(t);
  for (let i = 0; i < 5; i += 1) {
    fakeGoogle(purchased({ orderId: `GPA.B${i}` }));
    await verify({ productId: 'energy_pack_1', purchaseToken: `b${i}` });
  }
  const max = play.BATCH_GET_MAX;
  play.BATCH_GET_MAX = 2;
  t.after(() => { play.BATCH_GET_MAX = max; });
  await refunds.sweepRefunds();
  assert.deepEqual(google.batchCalls.map((c) => c.length), [2, 2, 1]);
});

// ── utils/googlePlay.js against a stubbed fetch ──────────────────────────────
test('googlePlay signs a service-account JWT and calls the purchase endpoints', async (t) => {
  // The tests above replaced these functions; load a fresh copy.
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
    if (url.includes('/orders:batchGet')) {
      return { ok: true, status: 200, json: async () => ({ orders: [{ orderId: 'GPA.1', state: 'REFUNDED', purchaseToken: 't1' }] }) };
    }
    if (url.includes('/voidedpurchases')) {
      return { ok: true, status: 200, json: async () => ({ voidedPurchases: [{ purchaseToken: 'v' }], tokenPagination: { nextPageToken: 'n' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ purchaseState: 0 }) };
  };
  t.after(() => {
    global.fetch = realFetch;
    delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  freshPlay._reset();
  assert.deepEqual(await freshPlay.getProductPurchase('energy_pack_1', 'abc'), { purchaseState: 0 });
  await freshPlay.consumeProductPurchase('energy_pack_1', 'abc');
  const voided = await freshPlay.listVoidedPurchases({ startTimeMillis: 1000, pageToken: 'pg' });
  assert.deepEqual(voided, { voidedPurchases: [{ purchaseToken: 'v' }], nextPageToken: 'n' });

  const api = calls.filter((c) => c.url.startsWith('https://androidpublisher'));
  const app = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.playmist.app';
  assert.equal(api[0].url, `${app}/purchases/products/energy_pack_1/tokens/abc`);
  assert.equal(api[0].opts.method, 'GET');
  assert.equal(api[1].url, `${app}/purchases/products/energy_pack_1/tokens/abc:consume`);
  assert.equal(api[1].opts.method, 'POST');
  const vq = new URL(api[2].url);
  assert.equal(vq.origin + vq.pathname, `${app}/purchases/voidedpurchases`);
  assert.equal(vq.searchParams.get('type'), '0');
  assert.equal(vq.searchParams.get('startTime'), '1000');
  assert.equal(vq.searchParams.get('token'), 'pg');
  const orders = await freshPlay.batchGetOrders(['GPA.1', 'GPA.2']);
  assert.deepEqual(orders, [{ orderId: 'GPA.1', state: 'REFUNDED', purchaseToken: 't1' }]);
  const bq = new URL(calls.at(-1).url);
  assert.equal(bq.origin + bq.pathname, `${app}/orders:batchGet`);
  assert.deepEqual(bq.searchParams.getAll('orderIds'), ['GPA.1', 'GPA.2']);
  assert.deepEqual(await freshPlay.batchGetOrders([]), []);
  assert.ok(api.every((c) => c.opts.headers.Authorization === 'Bearer AT'));
  // The access token is cached: one token request for every call.
  assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 1);

  await assert.rejects(freshPlay.getProductPurchase('energy_pack_1', 'bad/token'),
    (err) => err instanceof freshPlay.PlayError && err.reason === 'invalid_token');
});

test('googlePlay without a service account is a config error', async () => {
  delete require.cache[require.resolve('../utils/googlePlay')];
  const freshPlay = require('../utils/googlePlay');
  delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH;
  await assert.rejects(freshPlay.getProductPurchase('energy_pack_1', 'abc'),
    (err) => err.reason === 'config');
});
