/**
 * utils/iapProducts.js
 * The Energy packs the backend will honour, keyed by Play Console product ID.
 *
 * This is the only place that says how much Energy a pack is worth: the app
 * shows these amounts but never decides them, and Play only says what was paid
 * for. Each pack must exist (and be active) in Play Console as a one-time
 * product with the same ID. Packs are consumed after crediting, so they can be
 * bought again.
 *
 * A pack with `adFreeDays` also turns ads off for that many days
 * (users.ads_free_until), added on to any ad-free time the player still has.
 *
 * Prices (set in Play Console, listed here for reference only). Every larger
 * pack is better value in both currencies: a bonus on top of the ₹10 pack's
 * 50 Energy per ₹1. Product IDs carry no amount, so a pack can be retuned
 * here without creating a new Play product.
 *   energy_pack_1    500 Energy   ₹10  / $0.99
 *   energy_pack_2  2,750 Energy   ₹50  / $1.50   +10%
 *   energy_pack_3  6,000 Energy   ₹99  / $2.00   +21%   + 30 days without ads
 *   energy_pack_4 16,000 Energy   ₹249 / $5.00   +29%   + 30 days without ads
 *   energy_pack_5 35,000 Energy   ₹499 / $7.00   +40%   + 30 days without ads
 */
const PRODUCTS = Object.freeze({
  energy_pack_1: { energy: 500,   title: '500 Energy' },
  energy_pack_2: { energy: 2750,  title: '2,750 Energy' },
  energy_pack_3: { energy: 6000,  adFreeDays: 30, title: '6,000 Energy' },
  energy_pack_4: { energy: 16000, adFreeDays: 30, title: '16,000 Energy' },
  energy_pack_5: { energy: 35000, adFreeDays: 30, title: '35,000 Energy' },
});

const getProduct = (productId) =>
  (typeof productId === 'string' && Object.prototype.hasOwnProperty.call(PRODUCTS, productId))
    ? PRODUCTS[productId]
    : null;

/** The catalogue as the app receives it. */
const listProducts = () =>
  Object.entries(PRODUCTS).map(([productId, p]) => ({
    productId,
    title: p.title,
    energy: p.energy,
    ...(p.adFreeDays ? { adFreeDays: p.adFreeDays } : {}),
  }));

module.exports = { PRODUCTS, getProduct, listProducts };
