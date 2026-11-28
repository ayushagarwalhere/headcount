// Pot profiles for this week's firing, keyed by product id. One source for the 3D shelf, the SVG
// silhouettes in the product rows and the capacities in the product text ("350 ml").
//
// Units are millimetres. A profile is a list of [radius, height] points from the foot up the
// outside wall to the rim. The inside wall is the outside wall moved in by a constant thickness,
// and that thickness is solved numerically so the inside holds exactly the stated volume.
// Presentational only: nothing here touches the experiment path.

const lerp = (a, b, t) => a + (b - a) * t;

/** Radius of a profile at height y (linear between points). */
export function radiusAt(profile, y) {
  for (let i = 1; i < profile.length; i++) {
    const [r0, y0] = profile[i - 1];
    const [r1, y1] = profile[i];
    if (y >= Math.min(y0, y1) && y <= Math.max(y0, y1) && y1 !== y0) return lerp(r0, r1, (y - y0) / (y1 - y0));
  }
  return y <= profile[0][1] ? profile[0][0] : profile[profile.length - 1][0];
}

/** Volume in millilitres inside a wall of thickness t, from the inside floor to the rim. */
export function innerVolume(form, t) {
  const top = form.profile[form.profile.length - 1][1];
  const n = 2000;
  const h = (top - form.floor) / n;
  let v = 0;
  for (let i = 0; i < n; i++) {
    const y = form.floor + (i + 0.5) * h;
    const r = Math.max(0, radiusAt(form.profile, y) - t);
    v += Math.PI * r * r * h;
  }
  return v / 1000; // mm³ to ml
}

/** Solve the wall thickness that gives the target volume (bisection; volume falls as t grows). */
export function solveWall(form, targetMl) {
  let lo = 0.5;
  let hi = 20;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (innerVolume(form, mid) > targetMl) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function build(form) {
  const wall = form.volumeMl ? solveWall(form, form.volumeMl) : form.wall;
  return { ...form, wall, height: form.profile[form.profile.length - 1][1], rim: form.profile[form.profile.length - 1][0] };
}

export const FORMS = {
  // Kiln mug, 350 ml stoneware: straight, slightly flared wall, rolled rim, C handle.
  mug: build({
    id: 'mug',
    material: 'stoneware',
    volumeMl: 350,
    floor: 8,
    profile: [[33, 0], [36.5, 1.2], [37.5, 4], [38.2, 20], [39.4, 55], [40.6, 86], [41.4, 94], [41.6, 97]],
    handle: { radius: 4.2, points: [[40.5, 80], [55, 78], [60, 58], [55, 36], [39.5, 30]] },
    foot: 6,
  }),
  // Low bowl, 18 cm: rim diameter exactly 180 mm, 62 mm high, foot ring r 34 mm by 6 mm, S-curve flare.
  bowl: build({
    id: 'bowl',
    material: 'stoneware',
    wall: 5,
    floor: 11,
    profile: [[34, 0], [34, 6], [39, 8], [52, 14], [66, 24], [77, 36], [84, 46], [88, 54], [89.6, 59], [90, 62]],
    foot: 6,
  }),
  // Pour jug, 600 ml porcelain: bellied body, narrowing neck, flared rim with a pulled spout.
  jug: build({
    id: 'jug',
    material: 'porcelain',
    volumeMl: 600,
    floor: 6,
    profile: [[38, 0], [41, 1.5], [42, 5], [46, 26], [48.5, 52], [47, 80], [43, 104], [42, 114], [43.5, 122], [45, 128]],
    handle: { radius: 5, points: [[44, 116], [62, 112], [66, 86], [60, 58], [47, 44]] },
    spout: { halfAngleDeg: 20, out: 11, up: 5 },
    foot: 6,
  }),
};

/** Capacity in millilitres of the solved form (what "350 ml" on the label means). */
export function capacityMl(id) {
  const f = FORMS[id];
  return f && f.volumeMl ? innerVolume(f, f.wall) : null;
}

/**
 * Closed SVG path of a piece seen side-on: the outside profile mirrored, with the handle on the
 * left and the spout on the right. Returns { d, foot, viewBox, handle }.
 */
export function silhouette(id, { pad = 8 } = {}) {
  const f = FORMS[id];
  const H = f.height + (f.spout?.up ?? 0);
  const maxR = Math.max(...f.profile.map(([r]) => r)) + (f.spout?.out ?? 0);
  const hx = f.handle ? Math.max(...f.handle.points.map(([r]) => r)) + f.handle.radius : 0;
  const halfW = Math.max(maxR, hx);
  const W = halfW * 2 + pad * 2;
  const Ht = H + pad * 2;
  const cx = W / 2;
  const y = (v) => (Ht - pad - v).toFixed(2);
  const right = f.profile.map(([r, h], i) => {
    const last = i === f.profile.length - 1;
    const rr = last && f.spout ? r + f.spout.out : r;
    const hh = last && f.spout ? h + f.spout.up : h;
    return `${(cx + rr).toFixed(2)} ${y(hh)}`;
  });
  const left = [...f.profile].reverse().map(([r, h]) => `${(cx - r).toFixed(2)} ${y(h)}`);
  const d = `M${cx.toFixed(2)} ${y(0)}L${right.join('L')}L${left.join('L')}Z`;
  let handle = '';
  if (f.handle) {
    const pts = f.handle.points.map(([r, h]) => [cx - r, Number(y(h))]);
    handle = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}C${(pts[1][0] - 6).toFixed(2)} ${pts[1][1].toFixed(2)} ${(pts[3][0] - 6).toFixed(2)} ${pts[3][1].toFixed(2)} ${pts[4][0].toFixed(2)} ${pts[4][1].toFixed(2)}`;
  }
  const footW = radiusAt(f.profile, f.foot);
  const foot = `M${(cx - f.profile[0][0]).toFixed(2)} ${y(0)}L${(cx + f.profile[0][0]).toFixed(2)} ${y(0)}L${(cx + footW).toFixed(2)} ${y(f.foot)}L${(cx - footW).toFixed(2)} ${y(f.foot)}Z`;
  return { d, foot, handle, handleWidth: (f.handle?.radius ?? 0) * 2, viewBox: `0 0 ${W.toFixed(1)} ${Ht.toFixed(1)}`, width: W, height: Ht };
}

/** The silhouette as an SVG string, filled with the glaze tone over a bisque foot band. */
export function silhouetteSvg(id, tone, { title } = {}) {
  const s = silhouette(id);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${s.viewBox}" ${title ? `role="img" aria-label="${title}"` : 'aria-hidden="true" focusable="false"'} class="pot">
${s.handle ? `<path d="${s.handle}" fill="none" stroke="${tone}" stroke-width="${s.handleWidth}" stroke-linecap="round"/>` : ''}
<path d="${s.d}" fill="${tone}"/>
<path d="${s.foot}" fill="#D9CBB5"/>
</svg>`;
}
