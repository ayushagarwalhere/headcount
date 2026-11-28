// Kiln & Co. storefront: a re-creation of Flagsmith's "Testing a PayPal Button" example.
// The experiment: flag `paypal_button`, variation `show-paypal`, metric event `checkout_completed`.

import flagsmith from '/vendor/flagsmith.mjs';
import { CONFIG } from '/config.mjs';
import {
  PRODUCTS,
  COUNTRIES,
  PAYPAL_FLAG,
  CONVERSION_EVENT,
  formatPrice,
  cartTotal,
  addToCart,
  paymentMethods,
  shopperTraits,
} from '/lib/store.mjs';

const $ = (sel) => document.querySelector(sel);
const state = { shopper: null, cart: [], variant: null };

async function startFlagsmith() {
  await flagsmith.init({
    environmentID: CONFIG.environmentKey,
    api: CONFIG.apiUrl,
    enableEvents: true,
    eventProcessorConfig: { eventsApiUrl: CONFIG.eventsUrl },
  });
}

// ---- sign in -------------------------------------------------------------

async function signIn(email, country) {
  state.shopper = { id: email.trim().toLowerCase(), country };
  // Identify before any experiment flag is read, so the exposure carries the identity.
  await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));
  render();
}

// ---- checkout ------------------------------------------------------------

async function openCheckout() {
  // Resolves the flag and records the exposure for this identity.
  const flag = flagsmith.getExperimentFlag(PAYPAL_FLAG);
  const methods = paymentMethods(flag);
  state.variant = flag?.variant ?? 'control';
  const section = $('#checkout');
  section.dataset.variant = methods.includes('paypal') ? 'show-paypal' : 'control';
  $('#paypal').hidden = !methods.includes('paypal');
  $('#checkout-total').textContent = formatPrice(cartTotal(state.cart));
  show('checkout');
  // Send the exposure now, so a shopper who abandons checkout is still counted.
  await flagsmith.flushEvents();
  section.dataset.eventsSent = 'true';
}

async function pay(method) {
  const res = await fetch('/api/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ shopper: state.shopper.id, cart: state.cart, method }),
  });
  if (!res.ok) {
    $('#pay-error').textContent = 'The payment did not go through. Try again.';
    return;
  }
  const order = await res.json();
  flagsmith.trackEvent(CONVERSION_EVENT, { value: receiptImage(order) });
  // Send the conversion before the shopper can close the tab.
  await flagsmith.flushEvents();
  $('#order-number').textContent = order.number;
  $('#order-method').textContent = method === 'paypal' ? 'PayPal' : 'card';
  state.cart = [];
  show('confirmed');
  $('#confirmed').dataset.eventsSent = 'true';
}

// A photo of the packed order, so analytics can show what was bought.
// (Random pixels stand in for the camera image in this sample.)
function receiptImage(order) {
  const canvas = document.createElement('canvas');
  canvas.width = 900;
  canvas.height = 900;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(900, 900);
  for (let i = 0; i < img.data.length; i++) img.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
  ctx.putImageData(img, 0, 0);
  ctx.fillText(order.number, 20, 40);
  return canvas.toDataURL('image/png');
}

// ---- rendering -----------------------------------------------------------

function show(view) {
  for (const el of document.querySelectorAll('[data-view]')) el.hidden = el.dataset.view !== view;
  const focusTarget = document.querySelector(`[data-view="${view}"] h2`);
  focusTarget?.focus();
}

function render() {
  $('#who').textContent = state.shopper ? state.shopper.id : 'Not signed in';
  $('#bag-count').textContent = String(state.cart.reduce((n, l) => n + l.qty, 0));
  $('#to-checkout').disabled = state.cart.length === 0;
  $('#bag-total').textContent = formatPrice(cartTotal(state.cart));
  show(state.shopper ? 'shop' : 'signin');
}

function renderProducts() {
  const list = $('#products');
  list.innerHTML = '';
  for (const p of PRODUCTS) {
    const li = document.createElement('li');
    li.className = 'product';
    li.innerHTML = `
      <div class="swatch" style="--tone:${p.tone}" aria-hidden="true"><span></span></div>
      <div class="product-text">
        <h3>${p.name}</h3>
        <p>${p.detail}</p>
      </div>
      <div class="product-buy">
        <span class="price">${formatPrice(p.price)}</span>
        <button type="button" class="btn btn-quiet" data-add="${p.id}">Add to bag</button>
      </div>`;
    list.append(li);
  }
}

function wire() {
  const country = $('#country');
  for (const c of COUNTRIES) country.add(new Option(c.name, c.code));
  $('#signin-form').addEventListener('submit', (e) => {
    e.preventDefault();
    signIn($('#email').value, country.value);
  });
  $('#products').addEventListener('click', (e) => {
    const id = e.target.closest('[data-add]')?.dataset.add;
    if (!id) return;
    state.cart = addToCart(state.cart, id);
    render();
  });
  $('#to-checkout').addEventListener('click', openCheckout);
  $('#pay-card').addEventListener('click', () => pay('card'));
  $('#paypal').addEventListener('click', () => pay('paypal'));
  $('#back-to-shop').addEventListener('click', render);
}

renderProducts();
wire();
await startFlagsmith();
document.body.dataset.ready = 'true';
render();
