/**
 * utils/googlePlay.js
 * Google Play Developer API (androidpublisher v3) for in-app purchases.
 *
 * The app never grants Energy itself: it sends the purchase token Google gave
 * it, and we ask Google whether that token is a real, paid purchase of our
 * package before crediting anything (controllers/api/iapApi.js).
 *
 * Auth is a Google Cloud service account that has been granted access in Play
 * Console (Users and permissions → "View financial data" + "Manage orders and
 * subscriptions"). We sign its JWT ourselves with jsonwebtoken, so no Google
 * SDK is needed.
 *
 * Required env:
 *   GOOGLE_PLAY_SERVICE_ACCOUNT_PATH  path to the service account JSON key
 * Optional env:
 *   GOOGLE_PLAY_PACKAGE_NAME          defaults to com.playmist.app
 */
const fs = require('fs');
const jwt = require('jsonwebtoken');

const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

// purchases.products resource: purchaseState / consumptionState values.
const PURCHASE_STATE = { PURCHASED: 0, CANCELED: 1, PENDING: 2 };
const CONSUMPTION_STATE = { NOT_CONSUMED: 0, CONSUMED: 1 };

class PlayError extends Error {
  constructor(reason, message, status) {
    super(message || reason);
    // 'config' | 'invalid_token' | 'google' | 'network'
    this.reason = reason;
    this.status = status;
  }
}

const packageName = () => process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.playmist.app';

let serviceAccount = null;
const loadServiceAccount = () => {
  if (serviceAccount) return serviceAccount;
  const saPath = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH;
  if (!saPath) throw new PlayError('config', 'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH not set');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(saPath, 'utf8'));
  } catch (err) {
    throw new PlayError('config', `Cannot read Play service account: ${err.message}`);
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new PlayError('config', 'Play service account JSON lacks client_email/private_key');
  }
  serviceAccount = parsed;
  return serviceAccount;
};

let tokenCache = { accessToken: null, expiresAt: 0 };

const getAccessToken = async () => {
  if (tokenCache.accessToken && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.accessToken;
  }
  const sa = loadServiceAccount();
  const tokenUri = sa.token_uri || DEFAULT_TOKEN_URI;
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    { iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600 },
    sa.private_key,
    { algorithm: 'RS256' }
  );

  let res, body;
  try {
    res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    throw new PlayError('network', `Play token request failed: ${err.message}`);
  }
  if (!res.ok || !body.access_token) {
    throw new PlayError('config', `Play token request refused: ${res.status} ${body.error || ''}`.trim(), res.status);
  }
  tokenCache = {
    accessToken: body.access_token,
    expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  };
  return tokenCache.accessToken;
};

const productUrl = (productId, purchaseToken, action = '') =>
  `${API_BASE}/${encodeURIComponent(packageName())}/purchases/products/` +
  `${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}${action}`;

const call = async (url, method) => {
  const accessToken = await getAccessToken();
  let res, body;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    throw new PlayError('network', `Play API request failed: ${err.message}`);
  }
  if (!res.ok) {
    const msg = body?.error?.message || `HTTP ${res.status}`;
    // 400/404/410: Google does not know this token for this product/package.
    if ([400, 404, 410].includes(res.status)) throw new PlayError('invalid_token', msg, res.status);
    // 401/403: our service account is not set up or lacks Play Console access.
    if ([401, 403].includes(res.status)) throw new PlayError('config', msg, res.status);
    throw new PlayError('google', msg, res.status);
  }
  return body;
};

/** purchases.products.get — the authoritative state of one purchase. */
const getProductPurchase = (productId, purchaseToken) =>
  call(productUrl(productId, purchaseToken), 'GET');

/** purchases.products.consume — finishes a consumable so it can be bought again. */
const consumeProductPurchase = (productId, purchaseToken) =>
  call(productUrl(productId, purchaseToken, ':consume'), 'POST');

/**
 * purchases.voidedpurchases.list — one page of in-app purchases that were
 * refunded, charged back or cancelled since `startTimeMillis` (Google keeps
 * 30 days). Returns { voidedPurchases: [...], nextPageToken }.
 */
const listVoidedPurchases = async ({ startTimeMillis, pageToken } = {}) => {
  const qs = new URLSearchParams({ type: '0', maxResults: '1000' });
  if (startTimeMillis) qs.set('startTime', String(startTimeMillis));
  if (pageToken) qs.set('token', pageToken);
  const body = await call(
    `${API_BASE}/${encodeURIComponent(packageName())}/purchases/voidedpurchases?${qs}`,
    'GET'
  );
  return {
    voidedPurchases: body.voidedPurchases || [],
    nextPageToken: body.tokenPagination?.nextPageToken || null,
  };
};

/** Test hook: forget the cached key and access token. */
const _reset = () => {
  serviceAccount = null;
  tokenCache = { accessToken: null, expiresAt: 0 };
};

/**
 * orders.batchGet — the current state of up to 1000 orders by order ID
 * (PROCESSED, PENDING, PENDING_REFUND, PARTIALLY_REFUNDED, REFUNDED,
 * CANCELED). Returns [{ orderId, state, purchaseToken, ... }].
 */
const BATCH_GET_MAX = 1000;
const batchGetOrders = async (orderIds) => {
  if (!orderIds.length) return [];
  if (orderIds.length > BATCH_GET_MAX) throw new Error(`batchGetOrders takes at most ${BATCH_GET_MAX} IDs`);
  const qs = new URLSearchParams();
  for (const id of orderIds) qs.append('orderIds', id);
  const body = await call(
    `${API_BASE}/${encodeURIComponent(packageName())}/orders:batchGet?${qs}`,
    'GET'
  );
  return body.orders || [];
};

module.exports = {
  PlayError,
  PURCHASE_STATE,
  CONSUMPTION_STATE,
  packageName,
  getProductPurchase,
  consumeProductPurchase,
  listVoidedPurchases,
  batchGetOrders,
  BATCH_GET_MAX,
  _reset,
};
