// The experiment health badge: one small SVG in the shields style that says whether the last
// run still counted every arm. Pure string SVG, no dependencies, no fonts to load.
//
//   badgeState(result)        { state, message } from result.json, or the in-memory run result
//   badgeSvg(result, opts)    the SVG string
//   writeBadge(dir, result)   writes <dir>/badge.svg; never throws (a badge must not fail a job)
//   badgeCommand(argv)        `headcount badge <result-dir> [--out badge.svg] [--label text]`
//
// Read-only over the verdict: counted, not counted and no verdict come straight from the
// rows verdict.mjs wrote. Nothing here judges.

import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';

export const BADGE_FILE = 'badge.svg';
export const DOCS_URL = 'https://github.com/ayushagarwalhere/headcount/blob/main/docs/badge.md';

// Colours chosen for white text at 4.5:1 or better (WCAG AA for small text).
export const COLOURS = { label: '#3d444d', counted: '#1a7f37', 'not-counted': '#cf222e', 'no-verdict': '#59636e' };

const MAX_ARM = 20; // characters of an arm name before it is cut with an ellipsis
const MAX_LIST = 26; // characters of a joined arm list before it becomes "first +N"

// Verdana advance widths in 1/2048 em, the font shields badges are measured in. Text is also
// given textLength, so a fallback font is stretched to the same box instead of overflowing.
const ADV = {
  ' ': 720, '!': 802, '"': 937, '#': 1716, $: 1302, '%': 2213, '&': 1477, "'": 551, '(': 909, ')': 909, '*': 1302, '+': 1716, ',': 745, '-': 864, '.': 745, '/': 1302,
  ':': 931, ';': 931, '<': 1716, '=': 1716, '>': 1716, '?': 1112, '@': 2048, '[': 909, '\\': 1302, ']': 909, '^': 1716, _: 1302, '`': 1302, '{': 1302, '|': 909, '}': 1302, '~': 1716,
  a: 1229, b: 1263, c: 1058, d: 1263, e: 1191, f: 720, g: 1263, h: 1300, i: 563, j: 694, k: 1212, l: 563, m: 1995, n: 1300, o: 1219, p: 1263, q: 1263, r: 873, s: 1067,
  t: 809, u: 1300, v: 1212, w: 1675, x: 1212, y: 1212, z: 1081,
  A: 1401, B: 1415, C: 1430, D: 1577, E: 1295, F: 1178, G: 1587, H: 1540, I: 868, J: 925, K: 1424, L: 1141, M: 1720, N: 1532, O: 1638, P: 1243, Q: 1638, R: 1446, S: 1405,
  T: 1253, U: 1503, V: 1401, W: 2025, X: 1408, Y: 1253, Z: 1408, '…': 1636,
};
const DIGIT = 1302;
const FONT_PX = 11;

/** Width of a string in Verdana 11px, rounded up to a whole pixel. */
export function textWidth(s) {
  let units = 0;
  for (const ch of String(s)) units += ADV[ch] ?? (ch >= '0' && ch <= '9' ? DIGIT : 1300);
  return Math.ceil((units * FONT_PX) / 2048);
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// The verdict names a variation with no key by its value; the badge only needs to say which kind.
const armName = (label) => (/^\(variation with no key/.test(label) ? 'unkeyed variation' : cut(label, MAX_ARM));

/**
 * The badge's state. Accepts result.json ({ passed, rows }) or the run's own result
 * ({ verdict: { passed, rows } }). Anything without verdict rows is "no verdict".
 */
export function badgeState(result) {
  const v = result?.verdict ?? result;
  const rows = Array.isArray(v?.rows) ? v.rows : [];
  if (!rows.length || typeof v.passed !== 'boolean') return { state: 'no-verdict', message: 'no verdict', failing: [] };
  const failed = rows.filter((r) => r.status === 'fail');
  if (v.passed && !failed.length) return { state: 'counted', message: 'counted', failing: [] };
  const arms = [...new Set(rows.filter((r) => r.arm && r.arm !== 'all').map((r) => r.arm))];
  const failing = [...new Set(failed.filter((r) => r.arm && r.arm !== 'all').map((r) => r.arm))];
  let what;
  if (!failing.length) what = cut([...new Set(failed.map((r) => r.id))].join(', ') || 'a check failed', MAX_LIST);
  else if (failing.length > 1 && failing.length === arms.length) what = 'every arm';
  else {
    const names = failing.map(armName);
    const joined = names.join(', ');
    what = joined.length <= MAX_LIST ? joined : `${names[0]} +${names.length - 1}`;
  }
  return { state: 'not-counted', message: `not counted: ${what}`, failing };
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The badge as an SVG string. opts.label replaces the left-hand "experiment". */
export function badgeSvg(result, { label = 'experiment' } = {}) {
  const { state, message } = badgeState(result);
  const pad = 6;
  const lw = textWidth(label) + pad * 2;
  const mw = textWidth(message) + pad * 2;
  const w = lw + mw;
  const h = 20;
  const r = 3;
  const title = `${label}: ${message}`;
  // Two paths with their own rounded outer corners: no clipPath or gradient ids, so the SVG can
  // be inlined next to another badge without clashing. Whole-pixel edges stay sharp at 1x and 2x.
  const left = `M${r} 0H${lw}V${h}H${r}A${r} ${r} 0 0 1 0 ${h - r}V${r}A${r} ${r} 0 0 1 ${r} 0Z`;
  const right = `M${lw} 0H${w - r}A${r} ${r} 0 0 1 ${w} ${r}V${h - r}A${r} ${r} 0 0 1 ${w - r} ${h}H${lw}Z`;
  const text = (x, len, s) => `<text x="${x}" y="14" textLength="${len}" lengthAdjust="spacingAndGlyphs">${xml(s)}</text>`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${xml(title)}" data-state="${state}">`,
    `<title>${xml(title)}</title>`,
    `<path fill="${COLOURS.label}" d="${left}"/>`,
    `<path fill="${COLOURS[state]}" d="${right}"/>`,
    `<g fill="#fff" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="${FONT_PX}" text-rendering="geometricPrecision" aria-hidden="true">`,
    text(pad, lw - pad * 2, label),
    text(lw + pad, mw - pad * 2, message),
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}

/** The badge as a data: URI, for an <img> inside a self-contained page. */
export function badgeDataUri(result, opts) {
  return `data:image/svg+xml;base64,${Buffer.from(badgeSvg(result, opts)).toString('base64')}`;
}

/** Write <dir>/badge.svg. Returns the path, or null when it could not be written. Never throws. */
export function writeBadge(dir, result, opts) {
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, BADGE_FILE);
    writeFileSync(file, badgeSvg(result, opts));
    return file;
  } catch {
    return null;
  }
}

/** Read a result.json (or a folder holding one). A missing or unreadable file is "no verdict". */
export function readResult(path) {
  try {
    const file = existsSync(path) && statSync(path).isDirectory() ? join(path, 'result.json') : path;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const HELP = `headcount badge <result-dir> [--out badge.svg] [--label text]

  Writes the experiment health badge for a recorded run: "counted" (green), "not counted: <arm>"
  (red, names the failing variant) or "no verdict" (grey, also when result.json is missing).
  <result-dir>   the run's output folder (or its result.json)
  --out <file>   where to write (default <result-dir>/badge.svg; "-" prints to stdout)
  --label <text> left-hand text (default "experiment")
  Exit 0 whenever the badge was written, whatever it says. Publishing: ${DOCS_URL}
`;

export function badgeCommand(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { out: { type: 'string' }, label: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help || !positionals[0]) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }
  const src = resolve(positionals[0]);
  const svg = badgeSvg(readResult(src), values.label ? { label: values.label } : undefined);
  if (values.out === '-') {
    process.stdout.write(svg);
    return 0;
  }
  const isDir = existsSync(src) ? statSync(src).isDirectory() : !/\.json$/i.test(src);
  const out = resolve(values.out ?? join(isDir ? src : dirname(src), BADGE_FILE));
  try {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, svg);
  } catch (err) {
    console.error(`headcount: badge not written (${err.message})`);
    return 2;
  }
  console.log(`Wrote ${out} (${badgeState(readResult(src)).message}).`);
  return 0;
}
