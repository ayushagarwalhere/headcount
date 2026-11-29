// Pure store logic shared by the browser app and the unit tests.

import { EVENTS } from './events.mjs';

export const PAYPAL_FLAG = 'paypal_button';
export const PAYPAL_VARIATION = 'show-paypal';
export const CONVERSION_EVENT = EVENTS.CHECKOUT_COMPLETED;

export const PRODUCTS = [
  { id: 'mug', name: 'Kiln mug', detail: 'Stoneware, 350 ml, ash glaze', price: 2400, tone: '#b5835a' },
  { id: 'bowl', name: 'Low bowl', detail: 'Wheel-thrown, 18 cm, oat glaze', price: 3800, tone: '#8c9a7b' },
  { id: 'jug', name: 'Pour jug', detail: 'Porcelain, 600 ml, celadon', price: 5200, tone: '#7f9ca3' },
];

export const COUNTRIES = [
  { code: 'GB', name: 'United Kingdom' },
  { code: 'US', name: 'United States' },
  { code: 'DE', name: 'Germany' },
  { code: 'IN', name: 'India' },
];

export function formatPrice(pence, currency = 'GBP') {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(pence / 100);
}

export function cartTotal(cart) {
  return cart.reduce((sum, line) => {
    const p = PRODUCTS.find((x) => x.id === line.id);
    return p ? sum + p.price * line.qty : sum;
  }, 0);
}

export function addToCart(cart, id) {
  if (!PRODUCTS.some((p) => p.id === id)) throw new Error(`Unknown product ${id}`);
  const existing = cart.find((l) => l.id === id);
  if (existing) return cart.map((l) => (l.id === id ? { ...l, qty: l.qty + 1 } : l));
  return [...cart, { id, qty: 1 }];
}

/** Which payment buttons the checkout shows for a resolved experiment flag. */
export function paymentMethods(flag) {
  const showPaypal = Boolean(flag?.enabled && flag?.variant === PAYPAL_VARIATION);
  return showPaypal ? ['card', 'paypal'] : ['card'];
}

/** The identity and traits the app sends to Flagsmith for a signed-in shopper. */
export function shopperTraits(shopper) {
  return { country: shopper.country };
}
