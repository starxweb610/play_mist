/**
 * utils/gamecenter.js
 * Server-side verification for Apple Game Center sign-in (iOS).
 *
 * The iOS client calls GKLocalPlayer `fetchItems(forIdentityVerificationSignature:)`
 * and sends us the result. Apple signs
 *
 *     teamPlayerID (UTF-8) ‖ bundleID (UTF-8) ‖ timestamp (UInt64 big-endian) ‖ salt
 *
 * with the private key behind the certificate at `publicKeyUrl`. We fetch that
 * certificate from Apple, check it, and verify the signature, so the player ID
 * we trust is one Apple vouched for, never one the client merely claims.
 *
 * Optional env:
 *   GAMECENTER_BUNDLE_IDS  comma-separated accepted bundle IDs (default com.playmist.app)
 */

const crypto = require('crypto');

// Apple's signature is fresh when the app asks for it; an older one is a replay.
const MAX_SIGNATURE_AGE_MS = 60 * 60 * 1000;
const CERT_CACHE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

class GameCenterError extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.reason = reason; // 'invalid' | 'expired' | 'network'
  }
}

const acceptedBundleIds = () =>
  (process.env.GAMECENTER_BUNDLE_IDS || 'com.playmist.app')
    .split(',').map(s => s.trim()).filter(Boolean);

/** Only Apple's own HTTPS hosts may supply the signing certificate. */
function isApplePublicKeyUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === 'https:'
    && (url.hostname === 'apple.com' || url.hostname.endsWith('.apple.com'))
    && !url.username && !url.password && (url.port === '' || url.port === '443');
}

const certCache = new Map(); // url -> { cert, at }

/** Downloads (and caches) Apple's signing certificate. */
async function fetchAppleCert(url) {
  const hit = certCache.get(url);
  if (hit && Date.now() - hit.at < CERT_CACHE_MS) return hit.cert;
  let res;
  try {
    res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new GameCenterError('network', `Certificate download failed: ${err.message}`);
  }
  if (!res.ok) throw new GameCenterError('network', `Certificate download failed: HTTP ${res.status}`);
  let cert;
  try {
    cert = new crypto.X509Certificate(Buffer.from(await res.arrayBuffer()));
  } catch (err) {
    throw new GameCenterError('invalid', `Unreadable certificate: ${err.message}`);
  }
  certCache.set(url, { cert, at: Date.now() });
  return cert;
}

/** Big-endian UInt64 of a millisecond timestamp. */
function uint64BE(value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(value));
  return buf;
}

/**
 * Verifies a Game Center identity signature.
 * @param {{ playerId: string, bundleId: string, publicKeyUrl: string,
 *           signature: string, salt: string, timestamp: string|number }} params
 *   signature and salt are base64; timestamp is milliseconds since 1970.
 * @param {{ loadCert?: (url: string) => Promise<crypto.X509Certificate>, now?: number }} [opts]
 * @returns {Promise<{ playerId: string }>}
 * @throws {GameCenterError}
 */
async function verifyIdentity(params, { loadCert = fetchAppleCert, now = Date.now() } = {}) {
  const { playerId, bundleId, publicKeyUrl, signature, salt, timestamp } = params || {};
  if (![playerId, bundleId, publicKeyUrl, signature, salt].every(v => typeof v === 'string' && v)
      || !/^\d{1,16}$/.test(String(timestamp ?? ''))) {
    throw new GameCenterError('invalid', 'Missing or malformed Game Center fields');
  }
  if (!acceptedBundleIds().includes(bundleId)) {
    throw new GameCenterError('invalid', 'Unexpected bundle ID');
  }
  if (!isApplePublicKeyUrl(publicKeyUrl)) {
    throw new GameCenterError('invalid', 'Public key URL is not an Apple URL');
  }
  const ts = Number(timestamp);
  if (Math.abs(now - ts) > MAX_SIGNATURE_AGE_MS) {
    throw new GameCenterError('expired', 'Signature is too old');
  }

  const cert = await loadCert(publicKeyUrl);
  if (!/\bO=Apple Inc\.?(\n|,|$)/.test(cert.subject)) {
    throw new GameCenterError('invalid', 'Certificate is not issued to Apple');
  }
  if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) {
    throw new GameCenterError('invalid', 'Certificate is not currently valid');
  }

  const payload = Buffer.concat([
    Buffer.from(playerId, 'utf8'),
    Buffer.from(bundleId, 'utf8'),
    uint64BE(ts),
    Buffer.from(salt, 'base64'),
  ]);
  let ok = false;
  try {
    ok = crypto.verify('sha256', payload, cert.publicKey, Buffer.from(signature, 'base64'));
  } catch { ok = false; }
  if (!ok) throw new GameCenterError('invalid', 'Signature does not match');

  return { playerId };
}

module.exports = { verifyIdentity, isApplePublicKeyUrl, GameCenterError };
