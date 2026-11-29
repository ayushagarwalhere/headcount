// Impact in users: weekly traffic x committed rollout x split x share lost in the tracer run.
// Recorded runs under sample-app/.run/bench are read when present (they are not committed);
// the synthetic cases below always run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { impactLines, impactFor, parseWeeklyTraffic, armShareOfTraffic, about } from '../src/impact.mjs';
import { markdownSummary, terminalReport } from '../src/report.mjs';
import { reportData, htmlReport } from '../src/report-html.mjs';
import { resultFromFixture } from '../report/render.mjs';
import { setColour } from '../src/ui.mjs';

const BENCH = new URL('../../sample-app/.run/bench/', import.meta.url);
const SAMPLE_SPEC = JSON.parse(readFileSync(new URL('../../sample-app/.headcount/experiment.json', import.meta.url), 'utf8'));

function recorded(name) {
  const dir = new URL(`${name}/`, BENCH);
  if (!existsSync(new URL('result.json', dir))) return null;
  return {
    result: JSON.parse(readFileSync(new URL('result.json', dir), 'utf8')),
    spec: JSON.parse(readFileSync(new URL('experiment.json', dir), 'utf8')),
  };
}

const spec = (over = {}) => {
  const s = structuredClone(SAMPLE_SPEC);
  Object.assign(s.experiment.rollout, over);
  return s;
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

const row = (id, arm, status, expected, counted, extra = {}) => ({ id, arm, status, expected, counted, ...extra });
const conv = (arm, expected, counted) => row('conversions', arm, counted === expected ? 'pass' : 'fail', expected, counted, { metric: 'Checkout Completion', event: 'checkout_completed' });
const passRows = (arm, n, c) => [row('exposures', arm, 'pass', n, n), { id: 'results', arm, status: 'pass', text: '' }, conv(arm, c, c)];

for (const [name, expectLines] of [
  ['paypal-only-event-name', [['show-paypal', 200]]],
  ['event-name-case', [['control', 200], ['show-paypal', 200]]],
]) {
  test(`recorded ${name}: one line per failing arm at 4000 a week`, (t) => {
    const r = recorded(name);
    if (!r) return t.skip('recorded run not present');
    const out = impactLines({ spec: r.spec, passed: r.result.passed, rows: r.result.rows, weeklyTraffic: '4000' });
    assert.equal(out.note, null);
    assert.deepEqual(out.lines.map((l) => l.arm), expectLines.map(([a]) => a));
    for (const [i, [, perWeek]] of expectLines.entries()) {
      close(out.lines[i].perWeek, perWeek);
      close(out.lines[i].perDay, perWeek / 7);
      assert.equal(out.lines[i].kind, 'conversions');
      assert.match(out.lines[i].line, /^At 4,000 users a week who reach the paypal_button flag and match the PayPal markets audience, this PR would leave about 200 \S+ users a week \(about 29 a day\) whose Checkout Completion conversions Flagsmith would not count \(10% rollout x 50% split x 0 of \d+ Checkout Completion counted in the tracer run\)\.$/);
    }
    assert.match(out.footnote, /cannot know what fraction of real users match the audience/);
    assert.match(out.footnote, /synthetic and are not used/);
  });
}

test('recorded rename-country-trait: exposures lost, and an arm with no tracer is not sized', (t) => {
  const r = recorded('rename-country-trait');
  if (!r) return t.skip('recorded run not present');
  const out = impactLines({ spec: r.spec, passed: false, rows: r.result.rows, weeklyTraffic: 4000 });
  assert.equal(out.lines[0].kind, 'exposures');
  close(out.lines[0].perWeek, 200);
  assert.match(out.lines[0].line, /whom Flagsmith would not count in that arm at all/);
  assert.equal(out.lines[1].perWeek, null);
  assert.match(out.lines[1].line, /no tracer reached this arm/);
});

test('recorded unchanged run: a pass gives no line', (t) => {
  const r = recorded('unchanged');
  if (!r) return t.skip('recorded run not present');
  const out = impactLines({ spec: r.spec, passed: r.result.passed, rows: r.result.rows, weeklyTraffic: '4000' });
  assert.deepEqual(out, { lines: [], footnote: null, note: null });
});

test('partial loss: share lost is (expected - counted) / expected', () => {
  const rows = [...passRows('control', 26, 20), row('exposures', 'show-paypal', 'pass', 26, 26), { id: 'results', arm: 'show-paypal', status: 'pass' }, conv('show-paypal', 20, 15)];
  const out = impactLines({ spec: spec({ rollout_percentage: 100 }), passed: false, rows, weeklyTraffic: '4000' });
  assert.equal(out.lines.length, 1);
  close(out.lines[0].fraction, 0.25);
  close(out.lines[0].perWeek, 4000 * 0.5 * 0.25);
  assert.match(out.lines[0].line, /about 500 show-paypal users a week \(about 71 a day\)/);
  assert.match(out.lines[0].line, /15 of 20 Checkout Completion counted/);
});

test('two failing arms, different losses', () => {
  const rows = [row('exposures', 'control', 'fail', 30, 15), { id: 'results', arm: 'control', status: 'pass' }, conv('control', 20, 10), row('exposures', 'show-paypal', 'pass', 25, 25), { id: 'results', arm: 'show-paypal', status: 'pass' }, conv('show-paypal', 20, 5)];
  const out = impactLines({ spec: spec({ rollout_percentage: 100 }), passed: false, rows, weeklyTraffic: '10,000' });
  assert.deepEqual(out.lines.map((l) => [l.arm, l.kind]), [['control', 'exposures'], ['show-paypal', 'conversions']]);
  close(out.lines[0].perWeek, 10000 * 0.5 * 0.5);
  close(out.lines[1].perWeek, 10000 * 0.5 * 0.75);
  assert.match(out.lines[0].line, /15 of 30 exposures counted/);
});

test('10% rollout and an uneven split use the committed numbers, not the 100% CI rollout', () => {
  const s = spec({ rollout_percentage: 10, split: { 'show-paypal': 20 } });
  const shares = armShareOfTraffic(s);
  close(shares['show-paypal'].share, 0.02);
  close(shares.control.share, 0.08);
  const rows = [...passRows('control', 40, 30), row('exposures', 'show-paypal', 'pass', 15, 15), { id: 'results', arm: 'show-paypal', status: 'pass' }, conv('show-paypal', 10, 0)];
  const out = impactLines({ spec: s, passed: false, rows, weeklyTraffic: 50000 });
  close(out.lines[0].perWeek, 1000);
  assert.match(out.lines[0].line, /about 1,000 show-paypal users a week \(about 143 a day\)/);
  assert.match(out.lines[0].line, /10% rollout x 20% split/);
});

test('audience present: the line and footnote say so; absent: they do not', () => {
  const rows = [...passRows('control', 26, 20), row('exposures', 'show-paypal', 'pass', 26, 26), { id: 'results', arm: 'show-paypal', status: 'pass' }, conv('show-paypal', 18, 0)];
  const withAud = impactLines({ spec: spec(), passed: false, rows, weeklyTraffic: '4000' });
  assert.match(withAud.lines[0].line, /match the PayPal markets audience/);
  assert.match(withAud.footnote, /audience/);
  const s = spec({ audience: { match: 'any', segments: [] } });
  const without = impactLines({ spec: s, passed: false, rows, weeklyTraffic: '4000' });
  assert.match(without.lines[0].line, /^At 4,000 users a week who reach the paypal_button flag, this PR/);
  assert.doesNotMatch(without.footnote, /audience/);
});

test('results lost: the arm is missing from results', () => {
  const rows = [...passRows('control', 26, 20), row('exposures', 'show-paypal', 'pass', 26, 26), { id: 'results', arm: 'show-paypal', status: 'fail', text: 'missing from the results table' }, conv('show-paypal', 18, 0)];
  const out = impactLines({ spec: spec({ rollout_percentage: 100 }), passed: false, rows, weeklyTraffic: '700' });
  assert.equal(out.lines[0].kind, 'results');
  assert.match(out.lines[0].line, /about 350 show-paypal users a week \(about 50 a day\) missing from Flagsmith's results/);
});

test('over-counting (fired twice) is not reported as a loss', () => {
  const rows = [...passRows('control', 26, 20), row('exposures', 'show-paypal', 'pass', 26, 26), { id: 'results', arm: 'show-paypal', status: 'pass' }, row('conversions', 'show-paypal', 'fail', 18, 36, { metric: 'Checkout Completion' })];
  assert.deepEqual(impactLines({ spec: spec(), passed: false, rows, weeklyTraffic: '4000' }).lines, []);
});

test('pass, missing input and bad input give no line; bad input gives a clear note', () => {
  const rows = [...passRows('control', 26, 20), ...passRows('show-paypal', 26, 18)];
  assert.deepEqual(impactLines({ spec: spec(), passed: true, rows, weeklyTraffic: '4000' }).lines, []);
  const failing = [...passRows('control', 26, 20), conv('show-paypal', 18, 0)];
  for (const v of [undefined, null, '', '  ']) assert.deepEqual(impactLines({ spec: spec(), passed: false, rows: failing, weeklyTraffic: v }), { lines: [], footnote: null, note: null });
  for (const v of ['abc', '0', '-5', '1e3', '4000 users', 'NaN']) {
    const out = impactLines({ spec: spec(), passed: false, rows: failing, weeklyTraffic: v });
    assert.deepEqual(out.lines, []);
    assert.match(out.note, /is not a positive number of users a week, so the impact line is left out/);
  }
  assert.equal(parseWeeklyTraffic('4_000').value, 4000);
  assert.equal(parseWeeklyTraffic(' 2500.5 ').value, 2500.5);
});

test('display rounding', () => {
  assert.equal(about(0.4), 'less than 1');
  assert.equal(about(28.571), '29');
  assert.equal(about(285.7), '286');
  assert.equal(about(2000), '2,000');
  assert.equal(about(12345), '12,300');
});

test('job summary, terminal and report.html carry the line on a red run, nothing on a green one', () => {
  setColour(false);
  const fx = JSON.parse(readFileSync(new URL('./fixtures/paypal-only-event-name.json', import.meta.url), 'utf8'));
  const result = resultFromFixture(fx);
  assert.equal(result.passed, false);
  result.impact = impactFor(result, '4000');
  assert.ok(result.impact.lines.length >= 1);
  const line = result.impact.lines[0].line;
  assert.ok(markdownSummary(result).includes('**Impact in users**'));
  assert.ok(markdownSummary(result).includes(line));
  assert.ok(terminalReport(result).includes(line));
  assert.ok(htmlReport(reportData(result)).includes('Impact in users.'));

  const clean = resultFromFixture(JSON.parse(readFileSync(new URL('./fixtures/clean-run.json', import.meta.url), 'utf8')));
  clean.impact = impactFor(clean, '4000');
  assert.deepEqual(clean.impact.lines, []);
  assert.ok(!markdownSummary(clean).includes('Impact in users'));
});
