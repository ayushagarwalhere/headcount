// "Flagsmith says": the experiment's own state, from recorded Flagsmith responses only.
// Committed fixtures always run; the sample app's bench records run when they are present.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { flagsmithState } from '../src/flagsmith-state.mjs';
import { resultFromFixture, resultFromRunDir } from '../report/render.mjs';
import { markdownSummary, terminalReport } from '../src/report.mjs';
import { reportData, htmlReport } from '../src/report-html.mjs';
import { prCommentBody } from '../src/pr-comment.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const DATE = /\d{4}-\d{2}-\d{2}/;
const BENCH = fileURLToPath(new URL('../../sample-app/.run/bench/', import.meta.url));
const benchCase = (id) => (existsSync(`${BENCH}${id}/flagsmith-responses.json`) && existsSync(`${BENCH}${id}/result.json`) ? `${BENCH}${id}` : null);

test('paypal-only-event-name fixture: show-paypal exposures counted, 0 conversions, no inference', () => {
  const r = resultFromFixture(fixture('paypal-only-event-name'));
  const s = r.flagsmith;
  const paypal = s.variants.find((v) => v.key === 'show-paypal');
  const control = s.variants.find((v) => v.key === 'control');
  // Numbers as Flagsmith returned them in the recorded exposures and results payloads.
  assert.equal(paypal.exposures, 25);
  assert.equal(paypal.identities, 25);
  assert.equal(paypal.conversions, 0);
  assert.equal(paypal.rate, 0);
  assert.equal(paypal.inference, 'null');
  assert.equal(paypal.chanceToWin, null);
  assert.equal(control.exposures, 27);
  assert.equal(control.conversions, 20);
  assert.equal(control.inference, 'baseline');
  // The fixture holds no experiment response: status stays unknown, never guessed.
  assert.equal(s.status, null);
  assert.equal(s.rollout, null);
  assert.equal(s.committedRollout, 10);
  assert.equal(
    s.sentence,
    'Flagsmith says: status not in this record, rollout 10% in your committed experiment. Checkout Completion: control 27 exposures, 20 converted (74.1%); show-paypal 25 exposures, 0 converted (0.0%), no chance to win yet (inference null).',
  );
});

test('the experiment response supplies status and the instance rollout', () => {
  const fx = fixture('paypal-only-event-name');
  const r = resultFromFixture({ ...fx, experiment: { status: 'running', experiment_rollout: { rollout_percentage: 100 } } });
  assert.equal(r.flagsmith.status, 'running');
  assert.equal(r.flagsmith.rollout, 100);
  assert.equal(r.flagsmith.rolloutSource, 'api');
  assert.match(r.flagsmith.sentence, /^Flagsmith says: running, rollout 100% on this CI instance \(10% in your committed experiment\)\. /);
  const kept = flagsmithState({ ...r, experiment: { status: 'running', experiment_rollout: { rollout_percentage: 10 } } });
  assert.match(kept.sentence, /rollout 10%, as in your committed experiment\./);
});

test('clean-run fixture: Flagsmith returned chance to win and lift', () => {
  const s = resultFromFixture(fixture('clean-run')).flagsmith;
  const paypal = s.variants.find((v) => v.key === 'show-paypal');
  assert.equal(paypal.inference, 'returned');
  assert.ok(paypal.chanceToWin > 0 && paypal.chanceToWin < 1);
  assert.match(s.sentence, /show-paypal \d+ exposures, \d+ converted \(\d+\.\d%\), chance to win \d+\.\d%, lift [+-]\d+\.\d%\.$/);
});

test('every committed fixture gives one plain line, no dates, no invented values', () => {
  for (const f of readdirSync(new URL('./fixtures/', import.meta.url)).filter((x) => x.endsWith('.json'))) {
    const fx = fixture(f.replace(/\.json$/, ''));
    const s = resultFromFixture(fx).flagsmith;
    assert.ok(s.sentence.startsWith('Flagsmith says: '), f);
    assert.ok(!s.sentence.includes('\n'), f);
    assert.ok(!DATE.test(s.sentence), f);
    assert.ok(!/undefined|NaN|null%/.test(s.sentence), `${f}: ${s.sentence}`);
    // Each arm's exposures equal what the exposures payload summed to, or 0 when the payload had none for it.
    for (const v of s.variants) {
      const sum = (fx.flagsmith.exposures.payload?.timeseries?.points ?? []).reduce((n, p) => n + (p.new_identities?.[v.key] ?? 0), 0);
      assert.equal(v.exposures, sum, `${f} ${v.key}`);
    }
  }
});

test('no exposures and no results: says so instead of zeros', () => {
  const fx = fixture('paypal-only-event-name');
  const s = flagsmithState({ spec: fx.spec, metrics: fx.flagsmith.metrics, exposures: { payload: null }, results: { payload: null } });
  assert.equal(s.sentence, 'Flagsmith says: status not in this record, rollout 10% in your committed experiment. No exposures or results payload returned.');
  assert.ok(s.variants.every((v) => v.exposures == null && v.conversions == null));
});

test('the line is shown in the terminal report, the job summary, report.html and the PR comment', () => {
  const r = resultFromFixture(fixture('paypal-only-event-name'), { flagsmithVersion: '2.295.2' });
  const rest = r.flagsmith.sentence.replace(/^Flagsmith says:/, '');
  const md = markdownSummary({ ...r, tracersSent: 52 });
  const lines = md.split('\n');
  assert.match(lines[0], /^## /);
  assert.equal(lines[2], `**Flagsmith says:**${rest}`);
  assert.ok(terminalReport({ ...r, tracersSent: 52 }).includes(rest));
  const html = htmlReport(reportData(r, { source: 'local' }));
  const verdict = html.slice(html.indexOf('<section class="verdict"'), html.indexOf('</section>', html.indexOf('<section class="verdict"')));
  assert.ok(verdict.includes('<strong>Flagsmith says:</strong>'));
  assert.ok(verdict.includes('show-paypal 25 exposures, 0 converted (0.0%)'));
  const body = prCommentBody(r, { leg: 'default' });
  assert.ok(body.includes(`**Flagsmith says:**${rest}`));
  assert.ok(body.indexOf('Flagsmith says') < body.indexOf('| Variant |'));
});

// ---- recorded bench runs (sample-app/.run/bench), when present -------------------------------

const bench = {
  'paypal-only-event-name':
    'Flagsmith says: running, rollout 100% on this CI instance (10% in your committed experiment). Checkout Completion: control 26 exposures, 21 converted (80.8%); show-paypal 26 exposures, 0 converted (0.0%), no chance to win yet (inference null).',
  'event-name-case':
    'Flagsmith says: running, rollout 100% on this CI instance (10% in your committed experiment). Checkout Completion: control 29 exposures, 0 converted (0.0%); show-paypal 23 exposures, 0 converted (0.0%), no chance to win yet (inference null).',
  unchanged:
    'Flagsmith says: running, rollout 100% on this CI instance (10% in your committed experiment). Checkout Completion: control 23 exposures, 15 converted (65.2%); show-paypal 29 exposures, 24 converted (82.8%), no chance to win yet (inference null).',
};

for (const [id, sentence] of Object.entries(bench)) {
  const dir = benchCase(id);
  test(`bench record ${id}`, { skip: dir ? false : 'bench record not present' }, () => {
    const r = resultFromRunDir(dir);
    const saved = JSON.parse(readFileSync(`${dir}/result.json`, 'utf8'));
    // Status is what GET .../experiments/{id}/ returned during the run.
    assert.equal(r.flagsmith.status, saved.dashboardStatus);
    assert.equal(r.flagsmith.sentence, sentence);
  });
}
