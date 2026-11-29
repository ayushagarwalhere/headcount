// The experiment health badge against recorded runs: sample-app/.run/bench/<case>/result.json
// when a local benchmark has been run, otherwise the committed fixtures replayed through the
// same steps run.mjs takes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadFixture, replay } from './replay.mjs';
import { badgeState, badgeSvg, writeBadge, badgeCommand, readResult, textWidth, COLOURS } from '../src/badge.mjs';
import { markdownSummary } from '../src/report.mjs';

const BENCH = fileURLToPath(new URL('../../sample-app/.run/bench/', import.meta.url));

/** { passed, rows } for a recorded case: the bench result when present, else the fixture's verdict. */
function recorded(benchCase, fixture = benchCase) {
  const file = join(BENCH, benchCase, 'result.json');
  if (existsSync(file)) return { from: 'bench', result: JSON.parse(readFileSync(file, 'utf8')) };
  const { verdict } = replay(loadFixture(fixture));
  return { from: 'fixture', result: { passed: verdict.passed, rows: verdict.rows } };
}

const CASES = [
  { bench: 'unchanged', fixture: 'clean-run', state: 'counted', message: 'counted' },
  { bench: 'paypal-only-event-name', state: 'not-counted', message: 'not counted: show-paypal' },
  { bench: 'event-name-case', state: 'not-counted', message: 'not counted: every arm' },
  { bench: 'variation-without-key', state: 'not-counted', message: 'not counted: every arm' },
];

for (const c of CASES) {
  test(`badge for the recorded ${c.bench} run says "${c.message}"`, () => {
    const { result } = recorded(c.bench, c.fixture);
    assert.deepEqual([badgeState(result).state, badgeState(result).message], [c.state, c.message]);
    // The in-memory shape run.mjs passes ({ verdict }) gives the same badge as result.json.
    assert.equal(badgeState({ verdict: result }).message, c.message);
    const svg = badgeSvg(result);
    assert.match(svg, new RegExp(`<title>experiment: ${c.message}</title>`));
    assert.match(svg, new RegExp(`aria-label="experiment: ${c.message}"`));
    assert.ok(svg.includes(`fill="${COLOURS[c.state]}"`), 'right half has the state colour');
  });
}

test('no verdict: a missing result, an errored run and rows-less input are grey', () => {
  for (const input of [null, undefined, {}, { passed: false, rows: [] }, { rows: [{ id: 'exposures', arm: 'control', status: 'pass' }] }]) {
    const s = badgeState(input);
    assert.equal(s.state, 'no-verdict');
    assert.equal(s.message, 'no verdict');
  }
  assert.ok(badgeSvg(null).includes(`fill="${COLOURS['no-verdict']}"`));
  assert.equal(readResult(join(tmpdir(), 'hc-no-such-run', 'result.json')), null);
});

const row = (arm, status, id = 'exposures') => ({ id, arm, status, text: '' });

test('failing arms: one is named, a long name is cut, several become "first +N", all become "every arm"', () => {
  const three = (fails) => ({ passed: false, rows: ['control', 'a', 'b'].map((a) => row(a, fails.includes(a) ? 'fail' : 'pass')) });
  assert.equal(badgeState(three(['a'])).message, 'not counted: a');
  assert.equal(badgeState(three(['a', 'b'])).message, 'not counted: a, b');
  assert.equal(badgeState(three(['control', 'a', 'b'])).message, 'not counted: every arm');
  const long = 'show-paypal-and-apple-pay-at-checkout';
  const one = badgeState({ passed: false, rows: [row('control', 'pass'), row(long, 'fail')] }).message;
  assert.equal(one, 'not counted: show-paypal-and-app…');
  assert.ok(one.length <= 'not counted: '.length + 20);
  const many = { passed: false, rows: ['control', 'variant-alpha-long', 'variant-beta-long', 'variant-gamma'].map((a, i) => row(a, i ? 'fail' : 'pass')) };
  assert.equal(badgeState(many).message, 'not counted: variant-alpha-long +2');
  // A check that fails for all arms at once (quarantine) is named when no single arm fails.
  assert.equal(badgeState({ passed: false, rows: [row('control', 'pass'), row('all', 'fail', 'quarantine')] }).message, 'not counted: quarantine');
});

test('the SVG is self-contained, accessible and pixel-aligned', () => {
  const svg = badgeSvg(recorded('paypal-only-event-name').result);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="20" viewBox="0 0 \d+ 20" role="img"/);
  assert.equal((svg.match(/<title>/g) ?? []).length, 1);
  assert.doesNotMatch(svg, /\sid=|href=|<script|<image|@import|url\(/, 'no ids, links, scripts or external resources');
  // Every coordinate is a whole pixel, so edges stay sharp at 1x and 2x.
  for (const n of svg.match(/(?<=[ MHVAZ"])-?\d+\.\d+/g) ?? []) assert.fail(`fractional coordinate ${n}`);
  const [, w] = svg.match(/width="(\d+)"/);
  const lens = [...svg.matchAll(/textLength="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal(lens.length, 2);
  assert.equal(lens[0] + lens[1] + 24, Number(w), 'two halves of text plus 6px padding each side');
  assert.ok(textWidth('counted') < textWidth('not counted: show-paypal'));
  // XML-special characters in an arm name are escaped.
  assert.match(badgeSvg({ passed: false, rows: [row('control', 'pass'), row('a<b&"c', 'fail')] }), /a&lt;b&amp;&quot;c/);
});

test('custom left label', () => {
  const svg = badgeSvg(recorded('unchanged', 'clean-run').result, { label: 'checkout-api' });
  assert.match(svg, /<title>checkout-api: counted<\/title>/);
});

test('writeBadge never throws, and `headcount badge` writes beside result.json by default', () => {
  assert.equal(writeBadge(join('\0bad'), null), null);
  const dir = mkdtempSync(join(tmpdir(), 'hc-badge-'));
  const log = console.log;
  console.log = () => {};
  try {
    writeFileSync(join(dir, 'result.json'), JSON.stringify(recorded('paypal-only-event-name').result));
    assert.equal(badgeCommand([dir]), 0);
    assert.match(readFileSync(join(dir, 'badge.svg'), 'utf8'), /not counted: show-paypal/);
    assert.equal(badgeCommand([dir, '--out', join(dir, 'out', 'b.svg'), '--label', 'browser']), 0);
    assert.match(readFileSync(join(dir, 'out', 'b.svg'), 'utf8'), /browser: not counted/);
    // A folder with no result.json still gets a badge: "no verdict", exit 0.
    assert.equal(badgeCommand([join(dir, 'missing')]), 0);
    assert.match(readFileSync(join(dir, 'missing', 'badge.svg'), 'utf8'), /no verdict/);
    assert.equal(badgeCommand([]), 2);
  } finally {
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the job summary points at the badge', () => {
  const fx = loadFixture('paypal-only-event-name');
  const { verdict, causes } = replay(fx);
  const md = markdownSummary({
    verdict,
    spec: fx.spec,
    causes,
    timing: { total: 1000 },
    metrics: [],
    results: null,
    flagsmithVersion: '2.295.2',
    tracersSent: 0,
    notes: [],
  });
  assert.match(md, /\*\*Badge:\*\* `badge\.svg` beside report\.html reads "not counted: show-paypal"/);
  assert.match(md, /docs\/badge\.md/);
});
