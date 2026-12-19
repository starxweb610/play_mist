/**
 * controllers/api/iapApi.js
 * Google Play in-app purchases: Energy packs and Remove Ads.
 *
 *   GET  /api/v1/iap/products  the catalogue (product IDs + Energy amounts)
 *   POST /api/v1/iap/verify    { productId, purchaseToken } after a Play purchase
 *
 * verify asks Google whether the token is a paid purchase of that product,
 * then — in one DB transaction — records it in iap_purchases (unique per
 * token, so a token can never be credited twice) and grants it. Only after the
 * grant is committed do we consume / acknowledge it with Google; if that step
 * fails, the app's next verify call for the same token retries it, and Play
 * refunds anything left unacknowledged for 3 days, so a purchase is never kept
 * without being granted.
 */
const crypto = require('crypto');
const db = require('../../config/database');
const play = require('../../utils/googlePlay');
const { getProduct, listProducts } = require('../../utils/iapProducts');

const MAX_TOKEN_LENGTH = 1000;

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const readUserState = async (userId) => {
  const [rows] = await db.query('SELECT credits, remove_ads FROM users WHERE id = ?', [userId]);
  const u = rows[0] || {};
  return { credits: u.credits ?? null, removeAds: !!u.remove_ads };
};

// Consume (Energy) or acknowledge (Remove Ads) with Google, then mark the row
// finished. Failure is logged, not thrown: the grant already happened, and a
// later verify call for the same token will try again.
const finishWithGoogle = async (product, productId, purchaseToken, tokenHash, googlePurchase) => {
  try {
    if (product.kind === 'energy') {
      if (googlePurchase?.consumptionState !== play.CONSUMPTION_STATE.CONSUMED) {
        await play.consumeProductPurchase(productId, purchaseToken);
      }
    } else if (googlePurchase?.acknowledgementState !== 1) {
      await play.acknowledgeProductPurchase(productId, purchaseToken);
    }
    await db.query('UPDATE iap_purchases SET finished_at = NOW() WHERE token_hash = ?', [tokenHash]);
    return true;
  } catch (err) {
    console.error(`IAP finish failed for ${productId} (${tokenHash.slice(0, 12)}):`, err.message);
    return false;
  }
};

const playErrorResponse = (res, err) => {
  if (err instanceof play.PlayError) {
    if (err.reason === 'invalid_token') {
      return res.status(400).json({ error: 'invalid_purchase', message: 'Google Play does not recognise this purchase.' });
    }
    if (err.reason === 'config') {
      console.error('IAP Play config error:', err.message);
      return res.status(503).json({ error: 'billing_unavailable', message: 'Purchases are not available right now.' });
    }
    console.error('IAP Play API error:', err.message);
    return res.status(502).json({ error: 'play_unreachable', message: 'Could not reach Google Play. Try again.' });
  }
  return null;
};

/** GET /api/v1/iap/products */
exports.getProducts = (_req, res) => res.json({ products: listProducts() });

/** POST /api/v1/iap/verify */
exports.verifyPurchase = async (req, res) => {
  const userId = req.user.id;
  const { productId, purchaseToken } = req.body || {};

  const product = getProduct(productId);
  if (!product) return res.status(400).json({ error: 'unknown_product' });
  if (typeof purchaseToken !== 'string' || !purchaseToken || purchaseToken.length > MAX_TOKEN_LENGTH) {
    return res.status(400).json({ error: 'invalid_token' });
  }
  const tokenHash = hashToken(purchaseToken);

  try {
    // 1. Seen this token before? Then never credit again — just make sure the
    //    Google side is finished and report the current state.
    const [existing] = await db.query(
      'SELECT user_id, product_id, finished_at FROM iap_purchases WHERE token_hash = ?',
      [tokenHash]
    );
    if (existing.length) {
      const row = existing[0];
      if (row.product_id !== productId) return res.status(400).json({ error: 'product_mismatch' });

      if (Number(row.user_id) !== Number(userId)) {
        // Remove Ads belongs to the Google account, not to one of our accounts:
        // a player who reinstalled and got a new account restores it here.
        // Energy is never moved between accounts.
        if (product.kind !== 'remove_ads') {
          return res.status(409).json({ error: 'owned_by_other_account' });
        }
        const g = await play.getProductPurchase(productId, purchaseToken);
        if (g.purchaseState !== play.PURCHASE_STATE.PURCHASED) {
          return res.status(400).json({ error: 'not_purchased' });
        }
        await db.query('UPDATE users SET remove_ads = 1 WHERE id = ?', [userId]);
        return res.json({ status: 'restored', productId, energyAdded: 0, ...(await readUserState(userId)) });
      }

      if (!row.finished_at) {
        const g = await play.getProductPurchase(productId, purchaseToken).catch(() => null);
        if (g) await finishWithGoogle(product, productId, purchaseToken, tokenHash, g);
      }
      return res.json({ status: 'already_credited', productId, energyAdded: 0, ...(await readUserState(userId)) });
    }

    // 2. Ask Google.
    const g = await play.getProductPurchase(productId, purchaseToken);

    if (g.purchaseState === play.PURCHASE_STATE.PENDING) {
      // Slow payment methods (cash, some carriers). Nothing to grant yet; the
      // app verifies again when Play reports the purchase complete.
      return res.status(202).json({ status: 'pending', productId });
    }
    if (g.purchaseState !== play.PURCHASE_STATE.PURCHASED) {
      return res.status(400).json({ error: 'not_purchased' });
    }
    // The app passes our user ID as the obfuscated account ID when it starts
    // the purchase; a token bought for another account is refused.
    if (g.obfuscatedExternalAccountId && g.obfuscatedExternalAccountId !== String(userId)) {
      return res.status(403).json({ error: 'account_mismatch' });
    }
    // Consumed but unknown to us: it was finished somewhere other than this
    // backend, so there is nothing safe to grant.
    if (product.kind === 'energy' && g.consumptionState === play.CONSUMPTION_STATE.CONSUMED) {
      return res.status(409).json({ error: 'already_consumed' });
    }

    // 3. Record and grant together.
    const quantity = Math.max(1, parseInt(g.quantity, 10) || 1);
    const energy = product.kind === 'energy' ? product.energy * quantity : 0;
    const purchaseTime = g.purchaseTimeMillis ? new Date(Number(g.purchaseTimeMillis)) : null;

    const connection = await db.getConnection();
    let duplicate = false;
    try {
      await connection.beginTransaction();
      await connection.query(
        `INSERT INTO iap_purchases
           (user_id, platform, product_id, kind, token_hash, purchase_token, order_id, quantity, energy, purchase_time)
         VALUES (?, 'android', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, productId, product.kind, tokenHash, purchaseToken, g.orderId || null, quantity, energy, purchaseTime]
      );
      if (product.kind === 'energy') {
        await connection.query(
          `INSERT INTO credit_transactions (user_id, game_id, credits_used, source)
           VALUES (?, NULL, ?, 'purchase')`,
          [userId, -energy]
        );
        await connection.query(
          'UPDATE users SET credits = COALESCE(credits, 0) + ? WHERE id = ?',
          [energy, userId]
        );
      } else {
        await connection.query('UPDATE users SET remove_ads = 1 WHERE id = ?', [userId]);
      }
      await connection.commit();
    } catch (err) {
      await connection.rollback();
      // Two verify calls for one token raced; the other one granted it.
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      duplicate = true;
    } finally {
      connection.release();
    }
    if (duplicate) {
      return res.json({ status: 'already_credited', productId, energyAdded: 0, ...(await readUserState(userId)) });
    }

    // 4. Tell Google we are done with it.
    await finishWithGoogle(product, productId, purchaseToken, tokenHash, g);

    return res.json({ status: 'credited', productId, energyAdded: energy, ...(await readUserState(userId)) });
  } catch (err) {
    if (playErrorResponse(res, err)) return;
    console.error('verifyPurchase error:', err);
    return res.status(500).json({ error: 'internal_error' });
  }
};
