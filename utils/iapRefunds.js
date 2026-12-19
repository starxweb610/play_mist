/**
 * utils/iapRefunds.js
 * Takes back Energy packs that Google Play refunded (or that were charged
 * back or cancelled after we credited them).
 *
 * Every hour (and shortly after boot) two sources are read:
 *
 *   1. Google's voided purchases of the last 30 days (the most it keeps),
 *      which covers chargebacks and refunds made outside Play Console.
 *   2. The current state of every purchase of ours from the last
 *      ORDER_CHECK_DAYS that is not refunded yet (orders.batchGet). The
 *      voided list did not show a refunded test order even 10 minutes after
 *      Play marked it REFUNDED (2026-12-19), so the order state is the
 *      dependable signal. REFUNDED and CANCELED orders are reversed.
 *
 * Matches go by purchase token. Each one is reversed once, in one DB transaction:
 *
 *   - Energy: the pack's Energy is taken back, or as much as the player still
 *     has if they already spent some. The balance never goes below 0, so the
 *     app keeps working normally. A credit_transactions row (source 'refund')
 *     records what was taken.
 *   - Ad-free time: the pack's days come off users.ads_free_until. If that
 *     leaves no time in the future, ads are back on at once (NULL).
 *   - The purchase gets refunded_at and refund_energy_taken, so the same
 *     refund is never applied twice however often Google lists it.
 *
 * Re-reading the whole 30-day window each time needs no stored cursor and
 * catches up by itself after downtime. Assumes the single pm2 process the
 * app runs as.
 */
const crypto = require('crypto');
const db = require('../config/database');
const play = require('./googlePlay');

const POLL_MS = 60 * 60 * 1000;     // hourly
const FIRST_RUN_MS = 60 * 1000;     // a minute after boot
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PAGES = 20;
const ORDER_CHECK_DAYS = 90;
const REVERSED_ORDER_STATES = new Set(['REFUNDED', 'CANCELED']);

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Reverse one credited purchase. Returns what happened:
 * 'unknown' (not ours), 'already' (done before), or 'refunded'.
 */
async function refundPurchase(purchaseToken) {
  const tokenHash = hashToken(purchaseToken);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query(
      `SELECT id, user_id, energy, ad_free_days, refunded_at
       FROM iap_purchases WHERE token_hash = ? FOR UPDATE`,
      [tokenHash]
    );
    if (!rows.length) { await connection.rollback(); return { result: 'unknown' }; }
    const p = rows[0];
    if (p.refunded_at) { await connection.rollback(); return { result: 'already' }; }

    let taken = 0;
    if (p.user_id) {
      const [users] = await connection.query(
        'SELECT credits FROM users WHERE id = ? FOR UPDATE',
        [p.user_id]
      );
      if (users.length) {
        const balance = Math.max(0, Number(users[0].credits) || 0);
        taken = Math.min(p.energy, balance);
        if (taken > 0) {
          await connection.query(
            'UPDATE users SET credits = credits - ? WHERE id = ?',
            [taken, p.user_id]
          );
          await connection.query(
            `INSERT INTO credit_transactions (user_id, game_id, credits_used, source)
             VALUES (?, NULL, ?, 'refund')`,
            [p.user_id, taken]
          );
        }
        if (p.ad_free_days > 0) {
          await connection.query(
            `UPDATE users SET ads_free_until =
               CASE WHEN DATE_SUB(ads_free_until, INTERVAL ? DAY) > NOW()
                    THEN DATE_SUB(ads_free_until, INTERVAL ? DAY)
                    ELSE NULL END
             WHERE id = ? AND ads_free_until IS NOT NULL`,
            [p.ad_free_days, p.ad_free_days, p.user_id]
          );
        }
      }
    }
    // A deleted account (user_id NULL) has nothing to take back; the
    // purchase is still marked so it is not looked at again.
    await connection.query(
      'UPDATE iap_purchases SET refunded_at = NOW(), refund_energy_taken = ? WHERE id = ?',
      [taken, p.id]
    );
    await connection.commit();
    return { result: 'refunded', userId: p.user_id, energy: p.energy, taken, adFreeDays: p.ad_free_days };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

// Reverses one Google-reported purchase and keeps the counts and the log.
async function reverse(purchaseToken, orderId, counts) {
  counts.seen += 1;
  try {
    const r = await refundPurchase(purchaseToken);
    counts[r.result] += 1;
    if (r.result === 'refunded') {
      console.log(
        `💸 IAP refund: order ${orderId || '?'} user ${r.userId ?? 'deleted'} — ` +
        `took ${r.taken}/${r.energy} Energy, ${r.adFreeDays} ad-free days`
      );
    }
  } catch (err) {
    counts.failed += 1;
    console.error(`IAP refund failed for order ${orderId || '?'}:`, err.message);
  }
}

// Source 2: ask Google for the state of our own unrefunded recent orders.
async function sweepOrderStates(counts) {
  const [rows] = await db.query(
    `SELECT order_id FROM iap_purchases
     WHERE refunded_at IS NULL AND order_id IS NOT NULL
       AND created_at >= NOW() - INTERVAL ? DAY`,
    [ORDER_CHECK_DAYS]
  );
  const ids = rows.map((r) => r.order_id);
  for (let i = 0; i < ids.length; i += play.BATCH_GET_MAX) {
    const orders = await play.batchGetOrders(ids.slice(i, i + play.BATCH_GET_MAX));
    for (const o of orders) {
      if (REVERSED_ORDER_STATES.has(o.state) && o.purchaseToken) {
        await reverse(o.purchaseToken, o.orderId, counts);
      }
    }
  }
}

let running = false;

/** One sweep over Google's voided purchases. Returns counts, for logs and tests. */
async function sweepRefunds({ now = Date.now() } = {}) {
  if (running) return null;
  running = true;
  const counts = { seen: 0, refunded: 0, already: 0, unknown: 0, failed: 0 };
  try {
    let pageToken = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { voidedPurchases, nextPageToken } = await play.listVoidedPurchases({
        startTimeMillis: now - WINDOW_MS + 60 * 1000, // just inside Google's 30-day limit
        pageToken,
      });
      for (const v of voidedPurchases) {
        if (v.purchaseToken) await reverse(v.purchaseToken, v.orderId, counts);
      }
      if (!nextPageToken) break;
      pageToken = nextPageToken;
    }
    await sweepOrderStates(counts);
    return counts;
  } catch (err) {
    // No key yet, or Google unreachable: try again next hour.
    if (err instanceof play.PlayError) {
      console.warn(`IAP refund sweep skipped (${err.reason}): ${err.message}`);
      return null;
    }
    throw err;
  } finally {
    running = false;
  }
}

function startRefundScheduler() {
  if (!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH) {
    console.warn('⚠️  GOOGLE_PLAY_SERVICE_ACCOUNT_PATH not set — IAP refund sweep disabled');
    return;
  }
  const tick = () => sweepRefunds().catch((err) => console.error('IAP refund sweep error:', err));
  setTimeout(tick, FIRST_RUN_MS).unref();
  setInterval(tick, POLL_MS).unref();
  console.log('💸 IAP refund sweep scheduled (hourly)');
}

module.exports = { refundPurchase, sweepRefunds, startRefundScheduler };
