// Flagsmith identities are billed, so a shopper becomes one only once they place an order.
import { shopperTraits } from './store.mjs';

let identified = null;

/** Identify the shopper once per page; later calls reuse the first one. */
export function identifyShopper(flagsmith, shopper) {
  identified ??= flagsmith.identify(shopper.id, shopperTraits(shopper));
  return identified;
}
