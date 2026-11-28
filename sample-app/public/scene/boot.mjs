// Presentational layer for the shop view: SVG silhouettes for the product rows and the
// "This week's firing" band, plus the 3D shelf where it is safe to show it.
//
// The 3D never loads under test automation (navigator.webdriver), with ?scene=off, without
// WebGL, or anywhere but the shop view, so it cannot touch the tracer journeys Headcount drives
// through sign-in and checkout. It waits for the app to finish its own start-up first.

import { PRODUCTS, formatPrice } from '/lib/store.mjs';
import { silhouetteSvg, FORMS } from '/lib/forms.mjs';

const params = new URLSearchParams(location.search);
const automated = navigator.webdriver === true;
const sceneOff = automated || params.get('scene') === 'off';
const reduce = params.get('motion') === 'off' || matchMedia('(prefers-reduced-motion: reduce)').matches;

function whenReady(fn) {
  if (document.body.dataset.ready === 'true') return fn();
  const mo = new MutationObserver(() => {
    if (document.body.dataset.ready === 'true') {
      mo.disconnect();
      fn();
    }
  });
  mo.observe(document.body, { attributes: true, attributeFilter: ['data-ready'] });
}

function webgl() {
  try {
    const c = document.createElement('canvas');
    const ok = !!c.getContext('webgl2');
    return ok;
  } catch {
    return false;
  }
}

function swapSwatches() {
  for (const btn of document.querySelectorAll('#products [data-add]')) {
    const p = PRODUCTS.find((x) => x.id === btn.dataset.add);
    const sw = btn.closest('.product')?.querySelector('.swatch');
    if (!p || !sw || sw.dataset.pot) continue;
    sw.dataset.pot = p.id;
    sw.classList.add('swatch-pot');
    sw.innerHTML = silhouetteSvg(p.id, p.tone);
  }
}

function band() {
  const head = document.querySelector('[data-view="shop"] .shop-head');
  if (!head || document.getElementById('firing')) return document.getElementById('firing');
  const fig = document.createElement('figure');
  fig.className = 'firing';
  fig.id = 'firing';
  fig.innerHTML = `
    <div class="firing-stage" aria-hidden="true">
      <div class="firing-svg">${PRODUCTS.filter((p) => FORMS[p.id]).map((p) => `<span class="fp fp-${p.id}">${silhouetteSvg(p.id, p.tone)}</span>`).join('')}</div>
      <div class="firing-tags"></div>
    </div>
    <figcaption class="firing-cap">${PRODUCTS.map((p) => `<span class="fc" data-for="${p.id}"><span class="fc-name">${p.name}</span> <span class="fc-price">${formatPrice(p.price)}</span></span>`).join('')}</figcaption>
    <p class="firing-lab">Sample shop used to test Headcount. Prices and orders are simulated.</p>`;
  head.append(fig);
  return fig;
}

function start() {
  swapSwatches();
  const fig = band();
  if (!fig || sceneOff || !webgl()) return;
  const shop = document.querySelector('[data-view="shop"]');
  const stage = fig.querySelector('.firing-stage');
  const tags = fig.querySelector('.firing-tags');
  const qty = {};
  let shelf = null;
  let canvas = null;
  let loading = false;
  let settled = false;

  function drawTags() {
    if (!shelf) return;
    tags.innerHTML = '';
    for (const [id, n] of Object.entries(qty)) {
      if (!n) continue;
      const a = shelf.anchor(id);
      if (!a) continue;
      const t = document.createElement('span');
      t.className = 'tag';
      t.textContent = `× ${n}`;
      t.style.left = `${a.tag[0]}px`;
      t.style.top = `${a.tag[1]}px`;
      tags.append(t);
    }
  }

  async function open() {
    if (shelf || loading || shop.hidden) return;
    loading = true;
    try {
      const { mountShelf } = await import('/scene/shelf.js');
      if (shop.hidden) return;
      canvas = document.createElement('canvas');
      canvas.className = 'firing-canvas';
      stage.prepend(canvas);
      shelf = mountShelf(canvas, { products: PRODUCTS, motion: !reduce });
      canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); close(); fig.classList.remove('live'); });
      requestAnimationFrame(() => fig.classList.add('live'));
      if (!settled && !reduce) shelf.settle();
      settled = true;
      drawTags();
      window.__kilnShelf = shelf;
    } catch {
      close();
    } finally {
      loading = false;
    }
  }
  function close() {
    fig.classList.remove('live');
    shelf?.dispose();
    shelf = null;
    canvas?.remove();
    canvas = null;
    tags.innerHTML = '';
  }

  // The shop view is shown only after the app's identify() has resolved; open then, and drop
  // the canvas whenever another view (sign-in, checkout, confirmed) is on screen.
  new MutationObserver(() => (shop.hidden ? close() : open())).observe(shop, { attributes: true, attributeFilter: ['hidden'] });
  if (!shop.hidden) open();

  const list = document.getElementById('products');
  const turnFor = (e) => {
    const id = e.target.closest('.product')?.querySelector('[data-add]')?.dataset.add;
    if (id && shelf) shelf.turn(id);
  };
  list.addEventListener('pointerenter', (e) => { if (e.target.classList?.contains('product')) turnFor(e); }, true);
  list.addEventListener('focusin', turnFor);
  list.addEventListener('click', (e) => {
    const id = e.target.closest('[data-add]')?.dataset.add;
    if (!id) return;
    qty[id] = (qty[id] ?? 0) + 1;
    drawTags();
  });
  // An empty bag (after an order) clears the tags.
  const count = document.getElementById('bag-count');
  new MutationObserver(() => { if (count.textContent.trim() === '0') { for (const k of Object.keys(qty)) qty[k] = 0; drawTags(); } }).observe(count, { childList: true, characterData: true, subtree: true });
  // Tap a piece to focus its row.
  stage.addEventListener('click', (e) => {
    if (!shelf) return;
    const r = stage.getBoundingClientRect();
    const id = shelf.hit(e.clientX - r.left);
    document.querySelector(`#products [data-add="${id}"]`)?.focus();
  });
  new ResizeObserver(() => drawTags()).observe(stage);
}

whenReady(start);
