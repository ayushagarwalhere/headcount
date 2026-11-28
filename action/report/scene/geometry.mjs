// Banding wheel geometry: pure functions, no three.js, no DOM.
//
// Shared by the three.js scene, the SVG figure written into report.html and the landing page's
// micro-dials, so every surface draws the same rings from the same numbers.
//
// Units: 1 unit = 1 mm of a 200 mm wheel. Angles are radians, clockwise from 12 o'clock seen
// from above, in [0, 2π]. Nothing here decides pass or fail: status comes from the verdict rows.

export const TAU = Math.PI * 2;
export const MAX_ARMS = 4;
export const THIN_AT = 600; // over this many units, ticks thin to every 10th
export const R_OUTER = 84;
export const R_FLOOR = 20;
const STRIPE_GAP = 1.5;
const ARM_GAP = 3;

/** The metric shown on the wheel by default: the first one with an asserted expectation. */
export function defaultMetric(data) {
  // Prefer a metric the verdict asserted (pass or fail rows), then any with an expectation.
  for (const m of data.metrics ?? []) {
    if ((data.rows ?? []).some((r) => r.id === 'conversions' && r.metric === m.name && (r.status === 'pass' || r.status === 'fail'))) return m.name;
  }
  for (const m of data.metrics ?? []) {
    if ((data.arms ?? []).some((a) => a.metrics?.[m.name]?.expected != null)) return m.name;
  }
  return null;
}

export function wheelMetrics(data) {
  return (data.metrics ?? []).filter((m) => (data.arms ?? []).some((a) => a.metrics?.[m.name]?.expected != null));
}

function rowFor(data, id, arm, metric) {
  return (data.rows ?? []).find((r) => r.id === id && r.arm === arm && (metric == null || r.metric === metric)) ?? null;
}

const isInt = (x) => Number.isInteger(x) || Math.abs(x - Math.round(x)) < 1e-9;

/**
 * Lay out the stripes for one metric.
 * Returns { stripes, more, thinned, cold }.
 * Each stripe: { index, armIndex, arm, kind, metric, label, rIn, rOut, rMid, sent, unfinished,
 *   counted, units, continuous, step, status, pin, sweep, lap, hatches: [{ from, to, kind }],
 *   noReading, noReadingText, zeroSent, unkeyed, overText, tolText, gapText }
 * Hatch kinds: 'short' (red), 'tol' (grey), 'none' (grey, no reading), 'over' (red).
 */
export function layout(data, metricName = defaultMetric(data)) {
  const allArms = data.arms ?? [];
  const arms = allArms.slice(0, MAX_ARMS);
  const more = Math.max(0, allArms.length - MAX_ARMS);
  const metric = (data.metrics ?? []).find((m) => m.name === metricName) ?? null;
  const perArm = metric ? 2 : 1;
  const A = arms.length;
  const S = A * perArm;
  const cold = data.state === 'error' || data.state === 'cold';
  const w = S ? Math.min(5, (R_OUTER - R_FLOOR - (A - 1) * ARM_GAP) / S - STRIPE_GAP) : 5;
  const stripes = [];
  let r = R_OUTER;
  let thinned = false;
  arms.forEach((arm, armIndex) => {
    if (armIndex > 0) r -= ARM_GAP - STRIPE_GAP;
    const kinds = metric ? ['exposure', 'conversion'] : ['exposure'];
    for (const kind of kinds) {
      const rOut = r;
      const rIn = Math.max(R_FLOOR, r - w);
      r = rIn - STRIPE_GAP;
      const s = { index: stripes.length, armIndex, arm: arm.label, armKey: arm.key, kind, metric: kind === 'conversion' ? metric.name : null, rIn, rOut, rMid: (rIn + rOut) / 2 };
      Object.assign(s, cold ? coldStripe(arm, kind) : kind === 'exposure' ? exposureStripe(data, arm) : conversionStripe(data, arm, metric));
      s.step = s.units > THIN_AT ? 10 : 1;
      if (s.step > 1) thinned = true;
      s.label = stripeLabel(s);
      stripes.push(s);
    }
  });
  return { stripes, more, thinned, cold, metric: metric?.name ?? null, arms: A };
}

function coldStripe(arm, kind) {
  return { sent: 0, unfinished: 0, counted: null, units: 0, continuous: false, status: null, pin: null, sweep: 0, lap: 0, hatches: [], noReading: false, zeroSent: false, unkeyed: !!arm.unkeyed, cold: true, kindLabel: kind };
}

function finish(s) {
  // Shared rules for one stripe: scale, pin, glaze, tolerance, shortfall and over-count.
  const total = s.sent + s.unfinished;
  s.units = s.continuous ? 0 : total;
  s.hatches = [];
  s.lap = 0;
  if (s.noReading) {
    s.pin = total > 0 ? (TAU * s.sent) / total : null;
    s.sweep = 0;
    s.hatches.push({ from: 0, to: TAU, kind: 'none' });
    return s;
  }
  if (s.unkeyed) {
    s.pin = total > 0 ? (TAU * s.sent) / total : 0;
    s.sweep = 0;
    return s;
  }
  if (!(total > 0)) {
    s.pin = null;
    s.sweep = 0;
    s.zeroSent = true;
    return s;
  }
  s.pin = (TAU * s.sent) / total;
  const c = s.counted ?? 0;
  const raw = (TAU * c) / total;
  s.sweep = Math.min(raw, TAU);
  if (s.unfinished > 0) s.hatches.push({ from: s.pin, to: TAU, kind: 'tol' });
  if (s.status === 'fail' && c < s.sent) s.hatches.push({ from: s.sweep, to: s.pin, kind: 'short' });
  if (raw > TAU) {
    s.lap = Math.min(raw - TAU, TAU);
    if (s.status === 'fail') s.hatches.push({ from: 0, to: s.lap, kind: 'over', lap: 1 });
  }
  return s;
}

function exposureStripe(data, arm) {
  const row = rowFor(data, 'exposures', arm.label);
  const s = {
    sent: arm.sent?.tracers ?? 0,
    unfinished: arm.sent?.unfinished ?? 0,
    counted: data.exposuresNull ? null : arm.exposures ?? null,
    continuous: false,
    status: row?.status ?? null,
    rowText: row?.text ?? null,
    others: arm.others ?? 0,
    noReading: !!data.exposuresNull,
    noReadingText: 'Flagsmith returned no exposures',
    unkeyed: !!arm.unkeyed,
  };
  return finish(s);
}

function conversionStripe(data, arm, metric) {
  const m = arm.metrics?.[metric.name] ?? {};
  const row = rowFor(data, 'conversions', arm.label, metric.name);
  const expected = m.expected ?? 0;
  const continuous = metric.aggregation === 'sum' || !isInt(expected);
  const s = {
    sent: expected,
    unfinished: continuous ? 0 : arm.sent?.unfinished ?? 0,
    counted: data.resultsNull ? null : m.counted ?? null,
    continuous,
    aggregation: metric.aggregation,
    event: metric.event,
    status: row?.status ?? null,
    rowText: row?.text ?? null,
    noReading: !!data.resultsNull || m.expected == null,
    noReadingText: data.resultsNull ? 'Flagsmith returned no results' : `${metric.aggregation} metric: reported as a mean, not asserted`,
    unkeyed: !!arm.unkeyed,
  };
  finish(s);
  if (continuous) s.units = 0;
  return s;
}

const fmt = (n) => (n == null ? '' : isInt(n) ? String(Math.round(n)) : n.toFixed(2));

function stripeLabel(s) {
  const what = s.kind === 'exposure' ? 'exposures' : s.metric;
  if (s.cold) return `${s.arm} · ${s.kind === 'exposure' ? 'exposures' : 'conversions'}: not counted yet`;
  if (s.unkeyed) return `${s.arm} · ${what}: (variation with no key)`;
  if (s.noReading) return `${s.arm} · ${what}: no reading. ${s.noReadingText}`;
  if (s.zeroSent) return `${s.arm} · ${what}: ${s.rowText ?? 'nothing was sent'}`;
  return `${s.arm} · ${what} ${fmt(s.counted)} of ${fmt(s.sent)} counted`;
}

/** Extra lines for a stripe, each from the stripe's own numbers. */
export function stripeNotes(s) {
  const out = [];
  if (s.cold || s.noReading || s.unkeyed || s.zeroSent) return out;
  if (s.unfinished > 0) out.push(`+${s.unfinished} unfinished ${s.unfinished === 1 ? 'journey' : 'journeys'}, accepted either way`);
  if (s.hatches.some((h) => h.kind === 'short')) out.push(`${fmt(s.sent - (s.counted ?? 0))} not counted (sent − counted)`);
  if (s.kind === 'exposure' && s.others > 0) out.push(`${s.others} exposed ${s.others === 1 ? 'identity is' : 'identities are'} not tracers, allowed for`);
  if (s.kind === 'conversion' && s.status === 'info' && s.rowText) out.push(s.rowText);
  if (s.kind === 'conversion' && s.lap > 0 && s.status !== 'fail') out.push('more than fired: an SDK retry can store an event twice; only a shortfall fails');
  return out;
}

/** Tick angles for a stripe (thinned when over THIN_AT units). */
export function tickAngles(s) {
  const out = [];
  if (!s.units) return out;
  for (let k = 0; k < s.units; k += s.step) out.push({ k, theta: (TAU * k) / s.units, major: k % (10 * s.step) === 0 });
  return out;
}

/** Point on the platter in plan view: x right, y down the screen (SVG). */
export function planPoint(r, theta, cx = 0, cy = 0) {
  return [cx + r * Math.sin(theta), cy - r * Math.cos(theta)];
}

/** SVG arc path along radius r from angle a to b (clockwise). */
export function arcPath(r, a, b, cx = 0, cy = 0) {
  const span = Math.max(0, Math.min(TAU, b - a));
  if (span <= 0) return '';
  if (span >= TAU - 1e-6) {
    const [x0, y0] = planPoint(r, 0, cx, cy);
    const [x1, y1] = planPoint(r, Math.PI, cx, cy);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 1 1 ${x1.toFixed(2)} ${y1.toFixed(2)}A${r} ${r} 0 1 1 ${x0.toFixed(2)} ${y0.toFixed(2)}`;
  }
  const [x0, y0] = planPoint(r, a, cx, cy);
  const [x1, y1] = planPoint(r, a + span, cx, cy);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${span > Math.PI ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/** Annular sector (filled band) from a to b between rIn and rOut. */
export function bandPath(rIn, rOut, a, b, cx = 0, cy = 0) {
  const span = Math.max(0, Math.min(TAU, b - a));
  if (span <= 0) return '';
  if (span >= TAU - 1e-6) {
    return `${arcPath(rOut, 0, TAU, cx, cy)}Z${ringBack(rIn, cx, cy)}Z`;
  }
  const large = span > Math.PI ? 1 : 0;
  const [ax, ay] = planPoint(rOut, a, cx, cy);
  const [bx, by] = planPoint(rOut, a + span, cx, cy);
  const [cx2, cy2] = planPoint(rIn, a + span, cx, cy);
  const [dx, dy] = planPoint(rIn, a, cx, cy);
  const f = (n) => n.toFixed(2);
  return `M${f(ax)} ${f(ay)}A${rOut} ${rOut} 0 ${large} 1 ${f(bx)} ${f(by)}L${f(cx2)} ${f(cy2)}A${rIn} ${rIn} 0 ${large} 0 ${f(dx)} ${f(dy)}Z`;
}

function ringBack(r, cx, cy) {
  const [x0, y0] = planPoint(r, 0, cx, cy);
  const [x1, y1] = planPoint(r, Math.PI, cx, cy);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 1 0 ${x1.toFixed(2)} ${y1.toFixed(2)}A${r} ${r} 0 1 0 ${x0.toFixed(2)} ${y0.toFixed(2)}`;
}

/** Hand-push turn: decelerates and lands exactly on one revolution at T. */
export function turnAngle(t, T = 2.4, tau = 0.7) {
  if (t <= 0) return 0;
  if (t >= T) return TAU;
  return (TAU * (1 - Math.exp(-t / tau))) / (1 - Math.exp(-T / tau));
}

/** Hit test in plan coordinates (wheel space): which stripe and tick sit under (r, θ). */
export function hit(lay, r, theta) {
  const s = lay.stripes.find((x) => r >= x.rIn - 0.75 && r <= x.rOut + 0.75);
  if (!s) return null;
  if (!s.units) return { stripe: s.index, tick: null };
  const step = TAU / s.units;
  let k = Math.round(theta / step) % s.units;
  k = Math.round(k / s.step) * s.step;
  if (k >= s.units) k = 0;
  return { stripe: s.index, tick: k };
}

export const easeOutCubic = (x) => 1 - Math.pow(1 - x, 3);
export const easeInCubic = (x) => x * x * x;
export const easeInOutSine = (x) => -(Math.cos(Math.PI * x) - 1) / 2;
