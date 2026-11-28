// Unit tests: the part of a normal pipeline that runs on every pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addToCart,
  cartTotal,
  formatPrice,
  paymentMethods,
  shopperTraits,
  PAYPAL_VARIATION,
} from '../../public/lib/store.mjs';

test('adding the same product twice raises its quantity', () => {
  const cart = addToCart(addToCart([], 'mug'), 'mug');
  assert.deepEqual(cart, [{ id: 'mug', qty: 2 }]);
});

test('cart total sums price times quantity', () => {
  assert.equal(cartTotal([{ id: 'mug', qty: 2 }, { id: 'jug', qty: 1 }]), 2400 * 2 + 5200);
});

test('unknown products are refused', () => {
  assert.throws(() => addToCart([], 'teapot'));
});

test('prices are shown in pounds', () => {
  assert.equal(formatPrice(2400), '£24.00');
});

test('the PayPal variation shows both buttons', () => {
  assert.deepEqual(paymentMethods({ enabled: true, variant: PAYPAL_VARIATION }), ['card', 'paypal']);
});

test('control and a missing flag show card only', () => {
  assert.deepEqual(paymentMethods({ enabled: true, variant: 'control' }), ['card']);
  assert.deepEqual(paymentMethods(null), ['card']);
});

test('shoppers are identified with their country', () => {
  assert.deepEqual(shopperTraits({ id: 'a', country: 'GB' }), { shipping_country: 'GB' });
});
