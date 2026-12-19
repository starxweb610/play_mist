/**
 * utils/iapProducts.js
 * The in-app products the backend will honour, keyed by Play Console product ID.
 *
 * This is the only place that says how much Energy a pack is worth: the app
 * shows these amounts but never decides them, and Play only says what was paid
 * for. A product must exist (and be active) in Play Console with the same ID.
 *
 *   kind 'energy'      consumable: credits `energy` and is consumed, so it can be bought again
 *   kind 'remove_ads'  kept: sets users.remove_ads and is acknowledged, never consumed
 *
 * Prices live in Play Console, not here.
 */
const PRODUCTS = Object.freeze({
  energy_pack_small:  { kind: 'energy', energy: 500,  title: 'Small Energy Pack' },
  energy_pack_medium: { kind: 'energy', energy: 1500, title: 'Medium Energy Pack' },
  energy_pack_large:  { kind: 'energy', energy: 5000, title: 'Large Energy Pack' },
  remove_ads:         { kind: 'remove_ads', title: 'Remove Ads' },
});

const getProduct = (productId) =>
  (typeof productId === 'string' && Object.prototype.hasOwnProperty.call(PRODUCTS, productId))
    ? PRODUCTS[productId]
    : null;

/** The catalogue as the app receives it. */
const listProducts = () =>
  Object.entries(PRODUCTS).map(([productId, p]) => ({
    productId,
    kind: p.kind,
    title: p.title,
    ...(p.kind === 'energy' ? { energy: p.energy } : {}),
  }));

module.exports = { PRODUCTS, getProduct, listProducts };
