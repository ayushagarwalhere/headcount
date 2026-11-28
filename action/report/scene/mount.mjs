// DOM side of the banding wheel: canvas lifecycle, the one turn, labels projected from 3D
// anchors, keyboard, tooltip, live region, tiering, pausing, and the SVG fallback.
//
//   HeadcountWheel.mount(figure, data, { motion, metric, onStripe })  -> controller
//   HeadcountWheel.page(figure, data)                                 report.html glue

import { layout, stripeNotes, defaultMetric, hit, TAU, turnAngle, easeOutCubic, easeInCubic, easeInOutSine } from './geometry.mjs';
import { svgWheel } from '../svg.mjs';

const ELEV = (62 * Math.PI) / 180;
const PLAN = Math.PI / 2;

function reducedMotion() {
  const q = new URLSearchParams(location.search);
  if (q.get('motion') === 'off') return true;
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function webglOK() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const isDark = () => {
  const t = document.documentElement.dataset.theme;
  if (t) return t === 'dark';
  return matchMedia('(prefers-color-scheme: dark)').matches;
};
const fmt = (n) => (n == null ? '' : Number.isInteger(n) || Math.abs(n - Math.round(n)) < 1e-9 ? String(Math.round(n)) : n.toFixed(2));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Which tracer an incised tick stands for: Headcount's own record, never Flagsmith's. */
export function tracerForTick(data, s, k) {
  const list = (data.tracers ?? []).filter((t) => t.arm === s.arm);
  const done = list.filter((t) => t.finished);
  const open = list.filter((t) => !t.finished);
  let pool = done;
  if (s.kind === 'conversion') {
    const metric = (data.metrics ?? []).find((m) => m.name === s.metric);
    const ev = metric?.event;
    pool = [];
    for (const t of done) {
      const c = t.events?.[ev] ?? 0;
      const times = metric?.aggregation === 'count' ? c : c > 0 ? 1 : 0;
      for (let i = 0; i < times; i++) pool.push(t);
    }
  }
  if (k < pool.length) return { t: pool[k], of: pool.length, unfinished: false };
  const u = open[k - pool.length];
  return u ? { t: u, of: pool.length, unfinished: true } : null;
}

export function tickText(data, s, k) {
  const note = 'Flagsmith reports counts per arm, not per tracer.';
  const what = s.kind === 'exposure' ? 'exposures' : s.metric;
  const f = tracerForTick(data, s, k);
  if (!f) return `${s.arm} · ${what}, tick ${k + 1} of ${s.units}. ${note}`;
  const t = f.t;
  const bits = [];
  if (t.served?.length) bits.push(`served ${t.served.join(' and ')}`);
  if (t.exposuresSent != null) bits.push(`${t.exposuresSent} ${t.exposuresSent === 1 ? 'exposure' : 'exposures'} sent`);
  for (const [ev, n] of Object.entries(t.eventsSent ?? {})) bits.push(`${ev} sent ${n === 1 ? 'once' : `${n} times`}`);
  if (!t.eventsSent && Object.keys(t.events ?? {}).length) for (const [ev, n] of Object.entries(t.events)) bits.push(`${ev} fired ${n === 1 ? 'once' : `${n} times`}`);
  if (t.inExperiment === false) bits.push('not in the experiment');
  const pos = f.unfinished ? 'unfinished journey' : `${k + 1} of ${f.of}`;
  return `${s.arm}, tracer ${t.id}, ${pos}${bits.length ? `: ${bits.join(', ')}` : ''}. ${note}`;
}

function stripeText(s) {
  const notes = stripeNotes(s);
  return `${s.label}${notes.length ? `. ${notes.join('. ')}` : ''}.`;
}

export function mount(figure, data, opts = {}) {
  const stage = figure.querySelector('.wheel-stage');
  const svgWrap = figure.querySelector('.wheel-svg');
  const labels = figure.querySelector('.wheel-labels');
  const tip = figure.querySelector('.wheel-tip');
  const live = opts.live ?? document.getElementById('hc-live');
  const ctl = {
    data,
    metric: opts.metric ?? defaultMetric(data),
    lay: null,
    wheel: null,
    sel: { stripe: null, tick: null },
    motion: !(opts.motion === false || reducedMotion()),
    view: matchMedia('(max-width: 639px)').matches ? 'plan' : 'elev',
    listeners: new Set(),
  };
  ctl.lay = layout(data, ctl.metric);
  const emit = (type, detail) => ctl.listeners.forEach((fn) => fn(type, detail));
  ctl.on = (fn) => (ctl.listeners.add(fn), () => ctl.listeners.delete(fn));

  function drawSvg() {
    svgWrap.innerHTML = svgWheel(ctl.data, { metric: ctl.metric, id: `hc-svg-${Math.random().toString(36).slice(2, 7)}` });
  }

  // ---- fallback: the SVG figure stays; everything else on the page keeps working ----
  function toStatic(reason) {
    figure.classList.remove('live');
    figure.classList.add('wheel-static');
    figure.dataset.static = reason;
    labels.innerHTML = '';
    if (ctl.wheel) {
      try { ctl.wheel.dispose(); } catch {}
      ctl.wheel = null;
    }
    figure.querySelector('canvas')?.remove();
    stop();
  }

  let raf = 0;
  let tweens = [];
  let visible = true;
  const frameTimes = [];
  let tierChecked = false;

  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  function kick() {
    if (!raf && ctl.wheel) raf = requestAnimationFrame(loop);
  }
  let dirty = false;
  function renderOnce() {
    if (!ctl.wheel) return;
    if (!visible || document.hidden) { dirty = true; return; }
    dirty = false;
    ctl.wheel.render();
    placeLabels();
  }
  function addTween(t) {
    tweens.push({ start: performance.now(), ...t });
    if (!visible || !ctl.motion) finishTweens();
    else kick();
  }
  function finishTweens() {
    const list = tweens;
    tweens = [];
    for (const t of list) t.step(1);
    for (const t of list) t.done?.();
    renderOnce();
  }
  let last = 0;
  function loop(now) {
    raf = 0;
    if (!ctl.wheel) return;
    if (last && !tierChecked) {
      frameTimes.push(now - last);
      if (frameTimes.length === 10) tier();
      if (!ctl.wheel) return;
    }
    last = now;
    const still = [];
    const ended = [];
    for (const t of tweens) {
      const p = Math.min(1, Math.max(0, (now - t.start - (t.delay ?? 0)) / t.dur));
      if (now - t.start >= (t.delay ?? 0)) t.step(p);
      (p >= 1 ? ended : still).push(t);
    }
    tweens = still;
    for (const t of ended) t.done?.();
    ctl.wheel.render();
    placeLabels();
    if (tweens.length) raf = requestAnimationFrame(loop);
    else last = 0;
  }
  function tier() {
    tierChecked = true;
    const avg = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
    ctl.tierAvg = avg;
    if (avg > 50 && ctl.wheel?.low) return toStatic('slow');
    if (avg > 33 && !ctl.wheel.low) {
      ctl.wheel.low = true;
      ctl.wheel.dropEnvironment();
      ctl.wheel.resize(1);
      ctl.turnT = 1.2;
      frameTimes.length = 0;
      tierChecked = false;
    }
  }

  // ---- labels projected from 3D anchors ----
  function placeLabels() {
    if (!ctl.wheel || !labels.children.length) return;
    for (const el of labels.children) {
      const i = Number(el.dataset.i);
      const s = ctl.lay.stripes[i];
      if (!s && el.dataset.kind !== 'tray') continue;
      let xy;
      if (el.dataset.kind === 'num') {
        const a = (s.pin ?? 0) - (0.17 + 0.1 * s.index);
        xy = ctl.wheel.project(s.rMid, a, 1);
      } else if (el.dataset.kind === 'gap') {
        const h = s.hatches.find((x) => x.kind === 'short');
        if (!h) continue;
        xy = ctl.wheel.project(s.rOut + 7, (h.from + h.to) / 2, 1);
      } else if (el.dataset.kind === 'tray') {
        xy = ctl.wheel.projectWorld(126, -2, 14);
      }
      el.style.left = `${xy[0]}px`;
      el.style.top = `${xy[1]}px`;
    }
  }
  function buildLabels() {
    labels.innerHTML = '';
    for (const s of ctl.lay.stripes) {
      if (s.cold) continue;
      const n = document.createElement('span');
      n.className = 'wl';
      n.dataset.i = s.index;
      n.dataset.kind = 'num';
      n.textContent = String(s.index + 1);
      labels.append(n);
      if (s.hatches.some((h) => h.kind === 'short')) {
        const g = document.createElement('span');
        g.className = 'wl gap';
        g.dataset.i = s.index;
        g.dataset.kind = 'gap';
        g.textContent = `${fmt(s.sent - (s.counted ?? 0))} not counted`;
        labels.append(g);
      }
    }
    if (ctl.wheel?.hasTray) {
      const t = document.createElement('span');
      t.className = 'wl tray';
      t.dataset.i = 0;
      t.dataset.kind = 'tray';
      t.textContent = `${ctl.data.quarantined ?? 0} quarantined${(ctl.data.quarantined ?? 0) > 20 ? ` (+${ctl.data.quarantined - 20})` : ''}`;
      labels.append(t);
    }
  }
  function labelsOn(on) {
    for (const el of labels.children) el.classList.toggle('on', on);
  }

  // ---- the one turn ----
  function failingStripes() {
    return ctl.lay.stripes.filter((s) => s.status === 'fail').map((s) => s.index);
  }
  function finalState() {
    const w = ctl.wheel;
    w.wheel.rotation.y = 0;
    w.setSweep(TAU * 2);
    w.uni.uHatch.value = 1;
    w.brush.position.y = 5.2;
    w.setFlags(1);
    const f = failingStripes();
    w.setDim(f.length ? ctl.lay.stripes.map((s) => (f.includes(s.index) ? 0 : 1)) : []);
    labelsOn(true);
  }
  function announce() {
    if (!live) return;
    const word = ctl.data.state === 'pass' ? 'Pass' : ctl.data.state === 'fail' ? 'Fail' : 'No verdict';
    live.textContent = `${word}. ${ctl.lay.stripes.map((s) => s.label).join('. ')}.`;
  }
  ctl.play = function play({ retract = false } = {}) {
    const w = ctl.wheel;
    if (!w) return;
    tweens = [];
    labelsOn(false);
    const T = ctl.turnT ?? 2.4;
    const begin = () => {
      w.setSweep(0);
      w.uni.uHatch.value = 0;
      w.setFlags(0);
      w.setDim([]);
      w.brush.position.y = 2.2;
      addTween({
        dur: T * 1000,
        step: (p) => {
          const phi = turnAngle(p * T, T, T === 2.4 ? 0.7 : 0.35);
          w.wheel.rotation.y = phi;
          w.setSweep(phi);
        },
        done: () => { w.wheel.rotation.y = 0; w.setSweep(TAU * 2); },
      });
      addTween({ delay: T * 1000, dur: 240, step: (p) => { w.brush.position.y = 2.2 + 3 * easeOutCubic(p); w.uni.uHatch.value = p; } });
      const f = failingStripes();
      if (f.length) addTween({ delay: T * 1000, dur: 180 + 60 * f.length, step: (p) => w.setFlags(p) });
      addTween({ delay: T * 1000 + 200, dur: 200, step: () => {}, done: () => { labelsOn(true); announce(); } });
      if (f.length) {
        addTween({ delay: T * 1000 + 400, dur: 400, step: (p) => w.setDim(ctl.lay.stripes.map((s) => (f.includes(s.index) ? 0 : easeInOutSine(p)))) });
      }
    };
    if (!ctl.motion) {
      finalState();
      renderOnce();
      announce();
      return;
    }
    if (retract) {
      const from = [...w.uni.uSweep.value];
      addTween({ dur: 300, step: (p) => { const k = 1 - easeInCubic(p); for (let i = 0; i < from.length; i++) w.uni.uSweep.value[i] = from[i] * k; w.uni.uHatch.value = k; w.setFlags(k); }, done: begin });
    } else begin();
  };

  // ---- 3D start ----
  async function start3D() {
    if (opts.static || !webglOK()) return toStatic('no-webgl');
    let BandingWheel;
    try {
      ({ BandingWheel } = await import('./wheel.mjs'));
    } catch {
      return toStatic('no-module');
    }
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    stage.insertBefore(canvas, labels);
    let w;
    try {
      w = new BandingWheel(canvas, { dark: isDark() });
    } catch {
      canvas.remove();
      return toStatic('no-webgl');
    }
    ctl.wheel = w;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); toStatic('context-lost'); });
    w.setTheme(isDark(), css('--paper') || '#F4F1EA');
    w.setData(ctl.data, ctl.metric);
    w.setElevation(ctl.view === 'plan' ? PLAN : ELEV);
    w.resize();
    buildLabels();
    w.setSweep(0);
    w.render();
    figure.classList.add('live');
    ctl.play();
    window.__hcWheel = ctl;
  }

  // ---- public controls ----
  ctl.setView = (view) => {
    ctl.view = view;
    emit('view', view);
    const w = ctl.wheel;
    if (!w) return;
    const from = w.elev;
    const to = view === 'plan' ? PLAN : ELEV;
    addTween({ dur: 500, step: (p) => w.setElevation(from + (to - from) * easeInOutSine(p)) });
  };
  ctl.toggleView = () => ctl.setView(ctl.view === 'plan' ? 'elev' : 'plan');
  ctl.replay = () => ctl.play({ retract: true });
  ctl.setMetric = (name) => {
    ctl.metric = name;
    ctl.lay = layout(ctl.data, name);
    drawSvg();
    emit('layout', ctl.lay);
    if (!ctl.wheel) return;
    const conv = ctl.lay.stripes.filter((s) => s.kind === 'conversion').map((s) => s.index);
    ctl.wheel.setData(ctl.data, name);
    buildLabels();
    ctl.wheel.setSweep(TAU * 2);
    ctl.wheel.uni.uHatch.value = 1;
    ctl.wheel.setFlags(1);
    ctl.wheel.brush.position.y = 5.2;
    for (const i of conv) ctl.wheel.uni.uSweep.value[i] = 0;
    labelsOn(true);
    addTween({ dur: 1200, step: (p) => ctl.wheel.setSweep(TAU * easeOutCubic(p), conv) });
  };
  ctl.setData = (data, { replay = true } = {}) => {
    ctl.data = data;
    ctl.metric = defaultMetric(data);
    ctl.lay = layout(data, ctl.metric);
    drawSvg();
    emit('layout', ctl.lay);
    if (!ctl.wheel) return;
    const swap = () => {
      ctl.wheel.setData(data, ctl.metric);
      ctl.wheel.resize();
      buildLabels();
      ctl.play();
    };
    if (replay && ctl.motion) {
      const w = ctl.wheel;
      const from = [...w.uni.uSweep.value];
      labelsOn(false);
      addTween({ dur: 300, step: (p) => { const k = 1 - easeInCubic(p); for (let i = 0; i < from.length; i++) w.uni.uSweep.value[i] = from[i] * k; w.uni.uHatch.value = k; w.setFlags(k); }, done: swap });
    } else swap();
  };

  // ---- selection, tooltip, keyboard ----
  function highlight(stripe) {
    if (ctl.wheel && tweens.length === 0) {
      const f = failingStripes();
      const base = ctl.lay.stripes.map((s) => (f.length && !f.includes(s.index) ? 1 : 0));
      ctl.wheel.setDim(stripe == null ? base : ctl.lay.stripes.map((s) => (s.index === stripe ? 0 : 1)));
    }
    emit('highlight', stripe);
  }
  function select(stripe, tick, { speak = true, anchor } = {}) {
    ctl.sel = { stripe, tick };
    highlight(stripe);
    const s = stripe == null ? null : ctl.lay.stripes[stripe];
    if (ctl.wheel) ctl.wheel.focusTick(s && tick != null ? ctl.wheel.tickIndex(stripe, tick) : null);
    let text = '';
    if (s) text = tick != null && s.units ? tickText(ctl.data, s, tick) : stripeText(s);
    if (text && tip) {
      tip.hidden = false;
      tip.innerHTML = esc(text).replace(/(hc-[a-z0-9]+-\d+)/, '<b>$1</b>').replace('Flagsmith reports counts per arm, not per tracer.', '<span class="tip-note">Flagsmith reports counts per arm, not per tracer.</span>');
      let x;
      let y;
      if (anchor) [x, y] = anchor;
      else if (ctl.wheel && s) {
        const th = tick != null && s.units ? (TAU * tick) / s.units : s.pin ?? 0;
        [x, y] = ctl.wheel.project(s.rOut, th, 1);
      } else {
        x = stage.clientWidth / 2;
        y = 24;
      }
      const W = stage.clientWidth;
      tip.style.left = `${Math.max(0, Math.min(W - 300, x + 14))}px`;
      tip.style.top = `${Math.max(0, y + 14)}px`;
    } else if (tip) tip.hidden = true;
    if (speak && live && text) live.textContent = text;
    if (ctl.wheel && tweens.length === 0) renderOnce();
  }
  ctl.select = select;
  ctl.clear = () => {
    ctl.sel = { stripe: null, tick: null };
    if (tip) tip.hidden = true;
    if (ctl.wheel) ctl.wheel.focusTick(null);
    highlight(null);
    if (ctl.wheel && tweens.length === 0) renderOnce();
  };

  stage.addEventListener('keydown', (e) => {
    const S = ctl.lay.stripes;
    if (!S.length) return;
    let { stripe, tick } = ctl.sel;
    const s = stripe == null ? null : S[stripe];
    const key = e.key;
    let handled = true;
    if (key === 'ArrowDown') { stripe = stripe == null ? 0 : Math.min(S.length - 1, stripe + 1); tick = null; }
    else if (key === 'ArrowUp') { stripe = stripe == null ? 0 : Math.max(0, stripe - 1); tick = null; }
    else if (key === 'ArrowRight' || key === 'ArrowLeft') {
      if (stripe == null) { stripe = 0; tick = null; }
      const cur = S[stripe];
      if (cur.units) {
        const step = (e.shiftKey ? 10 : 1) * cur.step;
        const t0 = tick ?? (key === 'ArrowRight' ? -step : cur.units);
        tick = ((t0 + (key === 'ArrowRight' ? step : -step)) % cur.units + cur.units) % cur.units;
      }
    } else if (key === 'Home') { if (stripe == null) stripe = 0; tick = S[stripe].units ? 0 : null; }
    else if (key === 'End') { if (stripe == null) stripe = 0; const c = S[stripe]; tick = c.units ? Math.max(0, Math.round(c.sent) - 1) : null; }
    else if (key === 'p' || key === 'P') { ctl.toggleView(); }
    else if (key === 'r' || key === 'R') { ctl.replay(); }
    else if (key === 'Escape') { ctl.clear(); stage.focus(); }
    else handled = false;
    if (!handled) return;
    e.preventDefault();
    if (!['p', 'P', 'r', 'R', 'Escape'].includes(key)) select(stripe, tick);
    void s;
  });
  stage.addEventListener('blur', () => { if (tip) tip.hidden = true; });

  let pending = null;
  stage.addEventListener('pointermove', (e) => {
    if (!ctl.wheel || tweens.length) return;
    const rect = stage.getBoundingClientRect();
    pending = [e.clientX - rect.left, e.clientY - rect.top];
    if (ctl._hoverRaf) return;
    ctl._hoverRaf = requestAnimationFrame(() => {
      ctl._hoverRaf = 0;
      const [x, y] = pending;
      const p = ctl.wheel.unproject(x, y);
      const h = p ? hit(ctl.lay, p.r, p.theta) : null;
      if (!h) { if (ctl.sel.stripe != null) ctl.clear(); return; }
      if (h.stripe === ctl.sel.stripe && h.tick === ctl.sel.tick) return;
      select(h.stripe, h.tick, { speak: false, anchor: [x, y] });
    });
  });
  stage.addEventListener('pointerleave', () => { if (ctl.sel.stripe != null && document.activeElement !== stage) ctl.clear(); });
  stage.addEventListener('click', () => { if (ctl.sel.stripe != null) emit('pick', ctl.sel.stripe); });

  // ---- pausing: off-screen and hidden tabs render nothing ----
  const io = new IntersectionObserver((entries) => {
    visible = entries.some((x) => x.isIntersecting);
    if (!visible) { stop(); if (tweens.length) finishTweens(); }
    else if (dirty) renderOnce();
  }, { threshold: 0 });
  io.observe(stage);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stop(); if (tweens.length) finishTweens(); }
    else if (dirty) renderOnce();
  });
  let rz = 0;
  new ResizeObserver(() => {
    if (!ctl.wheel) return;
    cancelAnimationFrame(rz);
    rz = requestAnimationFrame(() => { ctl.wheel.resize(); renderOnce(); });
  }).observe(stage);
  const themeChange = () => {
    if (!ctl.wheel) return;
    ctl.wheel.setTheme(isDark(), css('--paper') || '#F4F1EA');
    renderOnce();
  };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', themeChange);
  new MutationObserver(themeChange).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  ctl.toStatic = toStatic;
  ctl.renderOnce = renderOnce;
  ctl.stats = () => ctl.wheel?.stats() ?? null;
  start3D();
  return ctl;
}

// ---- report.html glue ---------------------------------------------------------

function stripeListHtml(lay) {
  return `<ol class="stripes" id="hc-stripes">${lay.stripes
    .map((s) => {
      const notes = stripeNotes(s);
      const extra = s.rowText && (s.zeroSent || s.status === 'fail') && !s.label.includes(s.rowText) ? `<span class="why">${esc(s.rowText)}</span>` : '';
      return `<li data-stripe="${s.index}"><span class="n">${s.index + 1}</span><span class="t">${esc(s.label)}${extra}${notes.map((x) => `<span class="why${/not counted/.test(x) ? ' why-fail' : ''}">${esc(x)}</span>`).join('')}</span></li>`;
    })
    .join('')}</ol>${lay.more ? `<p class="quiet">${lay.more} more arms: see Flagsmith's results table below.</p>` : ''}`;
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  }
  if (btn) {
    btn.dataset.done = '';
    const was = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { delete btn.dataset.done; btn.textContent = was; }, 1600);
  }
}

export function page(figure, data) {
  if (!figure || !data) return null;
  const ctl = mount(figure, data);
  const doc = document;
  const md = doc.getElementById('hc-copy-md');
  md?.addEventListener('click', () => copyText(data.markdown ?? '', md));
  doc.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, b)));
  const viewBtns = [...doc.querySelectorAll('[data-view]')].filter((b) => b.tagName === 'BUTTON');
  const syncView = () => viewBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === ctl.view)));
  viewBtns.forEach((b) => b.addEventListener('click', () => ctl.setView(b.dataset.view)));
  syncView();
  doc.getElementById('hc-replay')?.addEventListener('click', () => ctl.replay());
  const sel = doc.getElementById('hc-metric');
  sel?.addEventListener('change', () => ctl.setMetric(sel.value));

  const linked = () => doc.querySelectorAll('[data-stripes], #hc-stripes li');
  ctl.on((type, d) => {
    if (type === 'view') syncView();
    if (type === 'layout') {
      const box = doc.getElementById('hc-stripe-list');
      if (box) box.innerHTML = stripeListHtml(d);
      wireList();
    }
    if (type === 'highlight') {
      for (const el of linked()) {
        const ids = el.dataset.stripes != null ? el.dataset.stripes.split(' ').map(Number) : [Number(el.dataset.stripe)];
        el.classList.toggle('hl', d != null && ids.includes(d));
      }
    }
    if (type === 'pick') {
      const s = ctl.lay.stripes[d];
      const row = doc.querySelector(`table.results tr[data-arm="${CSS.escape(s.arm)}"]`) ?? doc.querySelector(`.rd-arm[data-arm="${CSS.escape(s.arm)}"]`);
      row?.scrollIntoView({ behavior: ctl.motion ? 'smooth' : 'auto', block: 'center' });
    }
  });
  function wireList() {
    doc.querySelectorAll('#hc-stripes li').forEach((li) => {
      const i = Number(li.dataset.stripe);
      li.addEventListener('pointerenter', () => ctl.select(i, null, { speak: false }));
      li.addEventListener('pointerleave', () => ctl.clear());
    });
  }
  wireList();
  doc.querySelectorAll('[data-stripes]').forEach((el) => {
    const first = Number(el.dataset.stripes.split(' ')[0]);
    if (Number.isNaN(first)) return;
    el.addEventListener('pointerenter', () => ctl.select(first, null, { speak: false }));
    el.addEventListener('pointerleave', () => ctl.clear());
  });
  return ctl;
}
