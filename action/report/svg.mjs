// The banding wheel as a static SVG plan view: the first paint of report.html and the landing
// page, the figure when WebGL or JavaScript is off, and what prints. Same geometry as the 3D.

import { layout, tickAngles, planPoint, arcPath, bandPath, TAU } from './scene/geometry.mjs';

const C = {
  iron: '#2B2825',
  biscuit: '#E9E1D2',
  rim: '#D8CEBC',
  tick: '#766D60',
  glaze: '#2B1F18',
  pool: '#160F0B',
  brass: '#8A6A2E',
  pass: '#3F7A5C',
  red: '#B3361F',
  chip: '#8E2E1A',
};
const f = (n) => Number(n.toFixed(2));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Anchor for a stripe's numeral, beside its pin (plan view). */
export function numeralAnchor(s) {
  const a = (s.pin ?? 0) - (0.17 + 0.1 * s.index);
  return planPoint(s.rMid, a < 0 ? a + TAU : a);
}

export function svgWheel(data, { metric, id = 'hc-svg', micro = false, title } = {}) {
  const lay = layout(data, metric);
  const tray = !micro && !data.exposuresNull && !lay.cold;
  const vb = tray ? '-112 -112 266 224' : '-112 -112 224 224';
  const p = [];
  const pat = `${id}-hatch`;
  p.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" class="hc-svg${micro ? ' hc-svg-micro' : ''}" ${micro ? 'aria-hidden="true"' : `role="img" aria-labelledby="${id}-t"`}>`);
  if (!micro) p.push(`<title id="${id}-t">${esc(title ?? `Banding wheel, plan view: ${lay.stripes.map((s) => s.label).join('; ')}`)}</title>`);
  p.push('<defs>');
  p.push(`<pattern id="${pat}-r" width="2.4" height="2.4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.1" height="2.4" fill="${C.red}" fill-opacity="0.85"/></pattern>`);
  p.push(`<pattern id="${pat}-g" width="2.4" height="2.4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1" height="2.4" fill="${C.tick}" fill-opacity="0.5"/></pattern>`);
  p.push('</defs>');
  // wheel head and platter
  p.push(`<circle r="100" fill="${C.iron}"/>`);
  p.push(`<circle r="94" fill="${C.biscuit}"/>`);
  p.push(`<circle r="92.6" fill="none" stroke="${C.rim}" stroke-width="1"/>`);
  p.push(`<circle r="${f(lay.stripes.at(-1)?.rIn - 3 || 18)}" fill="none" stroke="${C.rim}" stroke-width="0.4"/>`);

  for (const s of lay.stripes) {
    const w = s.rOut - s.rIn;
    const glazeOut = s.rOut - Math.min(2, w * 0.42);
    const cls = `hc-s hc-s${s.index}`;
    p.push(`<g class="${cls}" data-stripe="${s.index}">`);
    if (s.cold) {
      p.push(`<path d="${bandPath(s.rIn, s.rOut, 0, TAU)}" fill="none" stroke="${C.tick}" stroke-width="0.5" stroke-dasharray="2 2" fill-rule="evenodd"/>`);
      p.push('</g>');
      continue;
    }
    // incised scale
    if (s.continuous && !s.noReading) {
      p.push(`<path d="${arcPath(s.rOut - 0.8, 0, TAU)}" fill="none" stroke="${C.tick}" stroke-width="0.5"/>`);
    } else if (!micro) {
      const ticks = tickAngles(s);
      let d = '';
      for (const t of ticks) {
        const len = t.major ? Math.min(w, 3.2) : Math.min(w, 2);
        const [x0, y0] = planPoint(s.rOut, t.theta);
        const [x1, y1] = planPoint(s.rOut - len, t.theta);
        d += `M${f(x0)} ${f(y0)}L${f(x1)} ${f(y1)}`;
      }
      if (d) p.push(`<path d="${d}" stroke="${C.tick}" stroke-width="0.45" fill="none"/>`);
    } else if (s.units) {
      p.push(`<path d="${bandPath(s.rOut - 1.2, s.rOut, 0, TAU)}" fill="${C.tick}" fill-opacity="0.35" fill-rule="evenodd"/>`);
    }
    // glaze: one continuous stroke, never per tracer
    if (s.sweep > 0) {
      p.push(`<path class="hc-glaze" d="${bandPath(s.rIn, glazeOut, 0, s.sweep)}" fill="${C.glaze}" fill-rule="evenodd"/>`);
      const poolFrom = Math.max(0, s.sweep - (2.5 * Math.PI) / 180);
      if (s.sweep < TAU - 1e-6) p.push(`<path d="${bandPath(s.rIn, glazeOut, poolFrom, s.sweep)}" fill="${C.pool}"/>`);
    }
    if (s.lap > 0) p.push(`<path d="${bandPath(s.rIn + w * 0.15, glazeOut - w * 0.1, 0, s.lap)}" fill="${C.pool}" stroke="${C.biscuit}" stroke-width="0.3"/>`);
    // hatches
    for (const h of s.hatches) {
      const red = h.kind === 'short' || h.kind === 'over';
      p.push(`<path class="hc-hatch hc-hatch-${h.kind}" d="${bandPath(s.rIn, s.rOut, h.from, h.to)}" fill="url(#${pat}-${red ? 'r' : 'g'})" fill-rule="evenodd"/>`);
    }
    // pin, cap, flag, or open ring for an unkeyed variation
    if (s.pin != null && !s.noReading) {
      const [px, py] = planPoint(s.rMid, s.pin);
      if (s.unkeyed) {
        p.push(`<circle cx="${f(px)}" cy="${f(py)}" r="1.4" fill="none" stroke="${C.brass}" stroke-width="0.6"/>`);
      } else {
        p.push(`<circle cx="${f(px)}" cy="${f(py)}" r="${micro ? 2.2 : 1.35}" fill="${s.status === 'pass' ? C.pass : C.brass}" stroke="${C.iron}" stroke-width="0.25"/>`);
        if (s.status === 'fail') {
          const [fx, fy] = planPoint(s.rMid + 4.2, s.pin);
          const [gx, gy] = planPoint(s.rMid + 2.0, s.pin + 0.05);
          p.push(`<path class="hc-flag" d="M${f(px)} ${f(py)}L${f(fx)} ${f(fy)}L${f(gx)} ${f(gy)}Z" fill="${C.red}"/>`);
        }
      }
    }
    if (!micro) {
      const [nx, ny] = numeralAnchor(s);
      p.push(`<text class="hc-num" x="${f(nx)}" y="${f(ny)}" text-anchor="middle" dominant-baseline="central">${s.index + 1}</text>`);
    }
    p.push('</g>');
  }
  if (tray) {
    const n = Math.min(20, data.quarantined ?? 0);
    p.push(`<rect x="109" y="-9" width="34" height="18" rx="2" fill="${C.biscuit}" stroke="${C.rim}" stroke-width="0.6"/>`);
    for (let i = 0; i < n; i++) {
      const cx = 113 + (i % 5) * 6.5;
      const cy = -5 + Math.floor(i / 5) * 3.4;
      p.push(`<circle cx="${cx}" cy="${cy}" r="2.4" fill="${C.chip}"/>`);
    }
  }
  p.push('</svg>');
  return p.join('');
}

/** 40 px micro-dial for the landing page's proof table. */
export function svgMicroDial(data, opts = {}) {
  return svgWheel(data, { ...opts, micro: true });
}
