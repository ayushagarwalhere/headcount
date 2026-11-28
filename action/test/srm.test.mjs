// The sample-ratio row: informational while Flagsmith returns srm_p_value as null (stock
// 2.295.2), a fifth check when it returns a number (the srm patch, or a fixed release).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { judge, failingArms, SRM_ALPHA, SRM_UPSTREAM_NOTE, SRM_TRACER_FLOOR, SRM_MIN_IDENTITIES } from '../src/verdict.mjs';
import { sentFromJournal } from '../src/driver.mjs';
import { resolvePatches, FLAGSMITH_PATCHES, PINNED_IMAGE } from '../src/boot.mjs';

const spec = {
  feature: { name: 'paypal_button', variations: [{ key: 'show-paypal', value: 'show-paypal' }] },
  experiment: { name: 'PayPal', rollout: { rollout_percentage: 10, split: { 'show-paypal': 50 } } },
  metrics: [{ name: 'Checkout Completion', event: 'checkout_completed', aggregation: 'occurrence' }],
};
const metrics = [{ id: 1, ...spec.metrics[0] }];

function flagsmith({ exposed, conv, srm, srmPatched }) {
  return {
    metrics,
    srmPatched,
    exposures: { payload: { timeseries: { points: [{ bucket: 'redacted', new_identities: exposed }], granularity: 'hour' }, excluded_identities: 0 } },
    results: {
      payload: {
        metrics: [
          {
            metric_id: 1,
            variants: Object.fromEntries(Object.entries(exposed).map(([k, n]) => [k, { n, sum: conv[k], sum_squares: conv[k] }])),
            inference: { 'show-paypal': null },
            conversions_timeseries: null,
          },
        ],
        srm_p_value: srm,
        exposures_timeseries: { points: [], granularity: 'hour' },
      },
    },
  };
}

function journal(control, paypal, { unfinishedNoArm = 0 } = {}) {
  const out = [];
  for (let i = 0; i < control; i++) out.push({ tracer: `c${i}`, arm: 'control', events: { checkout_completed: 1 } });
  for (let i = 0; i < paypal; i++) out.push({ tracer: `p${i}`, arm: 'show-paypal', events: { checkout_completed: 1 } });
  for (let i = 0; i < unfinishedNoArm; i++) out.push({ tracer: `u${i}`, arm: null, provisional: true });
  return out;
}

const row = (v) => v.rows.find((r) => r.id === 'sample-ratio');
const nonSrm = (v) => v.rows.filter((r) => r.id !== 'sample-ratio');

test('stock Flagsmith (srm_p_value null): the row is info with the same text as before, verdict unchanged', () => {
  const sent = sentFromJournal(journal(60, 60));
  const v = judge({ spec, sent, flagsmith: flagsmith({ exposed: { control: 60, 'show-paypal': 60 }, conv: { control: 60, 'show-paypal': 60 }, srm: null }) });
  assert.equal(v.passed, true);
  assert.deepEqual(row(v), { id: 'sample-ratio', arm: 'all', status: 'info', counted: null, text: `srm_p_value is null. ${SRM_UPSTREAM_NOTE}` });
  assert.equal(v.srm, null);
});

test('a null srm_p_value never fails a run, even when the arms are lopsided', () => {
  const sent = sentFromJournal(journal(90, 30));
  const v = judge({ spec, sent, flagsmith: flagsmith({ exposed: { control: 90, 'show-paypal': 30 }, conv: { control: 90, 'show-paypal': 30 }, srm: null }) });
  assert.equal(v.passed, true);
  assert.equal(row(v).status, 'info');
});

test('a numeric srm_p_value at or above the threshold is a passing check', () => {
  const sent = sentFromJournal(journal(63, 57));
  for (const srm of [0.583, SRM_ALPHA]) {
    const v = judge({ spec, sent, flagsmith: flagsmith({ exposed: { control: 63, 'show-paypal': 57 }, conv: { control: 63, 'show-paypal': 57 }, srm, srmPatched: true }) });
    assert.equal(v.passed, true);
    assert.equal(row(v).status, 'pass');
    assert.equal(row(v).counted, srm);
    assert.match(row(v).text, /control 63, show-paypal 57 exposed, split 50\/50/);
  }
});

test('a numeric srm_p_value below 0.001 fails the run on its own, as an all-arms row', () => {
  // Every other check passes: 60 control and 24 PayPal journeys finished and were all counted,
  // 36 journeys died before their page showed an arm, which the four checks accept either way.
  const sent = sentFromJournal(journal(60, 24, { unfinishedNoArm: 36 }));
  const v = judge({ spec, sent, flagsmith: flagsmith({ exposed: { control: 60, 'show-paypal': 24 }, conv: { control: 60, 'show-paypal': 24 }, srm: 8.8e-5, srmPatched: true }) });
  assert.ok(nonSrm(v).every((r) => r.status !== 'fail'), 'only the sample-ratio row fails');
  assert.equal(v.passed, false);
  assert.equal(row(v).status, 'fail');
  assert.equal(row(v).arm, 'all');
  assert.deepEqual(failingArms(v), []);
  assert.match(row(v).text, /^srm_p_value = 8\.8e-5, below 0\.001: Flagsmith counted control 60, show-paypal 24 exposed against a 50\/50 split/);
});

test('srm_p_value 0 (exposures in a variant the split gives no traffic) fails and prints 0', () => {
  const sent = sentFromJournal(journal(60, 60));
  const v = judge({ spec, sent, flagsmith: flagsmith({ exposed: { control: 60, 'show-paypal': 60 }, conv: { control: 60, 'show-paypal': 60 }, srm: 0, srmPatched: true }) });
  assert.equal(row(v).status, 'fail');
  assert.match(row(v).text, /^srm_p_value = 0, below/);
});

test('with the patch, a null srm_p_value says why (under 100 exposed) and stays info', () => {
  const sent = sentFromJournal(journal(26, 26));
  const v = judge({ spec, sent, flagsmith: flagsmith({ exposed: { control: 26, 'show-paypal': 26 }, conv: { control: 26, 'show-paypal': 26 }, srm: null, srmPatched: true }) });
  assert.equal(v.passed, true);
  assert.equal(row(v).status, 'info');
  assert.match(row(v).text, new RegExp(`${SRM_MIN_IDENTITIES} exposed identities .*52 exposed here`));
});

test('a split with three arms is printed control first', () => {
  const three = {
    ...spec,
    feature: { name: 'f', variations: [{ key: 'a', value: 'a' }, { key: 'b', value: 'b' }] },
    experiment: { name: 'x', rollout: { split: { a: 30, b: 20 } } },
  };
  const sent = sentFromJournal([
    ...journal(50, 0),
    ...Array.from({ length: 30 }, (_, i) => ({ tracer: `a${i}`, arm: 'a', events: { checkout_completed: 1 } })),
    ...Array.from({ length: 20 }, (_, i) => ({ tracer: `b${i}`, arm: 'b', events: { checkout_completed: 1 } })),
  ]);
  const v = judge({ spec: three, sent, flagsmith: flagsmith({ exposed: { control: 50, a: 30, b: 20 }, conv: { control: 50, a: 30, b: 20 }, srm: 1, srmPatched: true }) });
  assert.match(row(v).text, /control 50, a 30, b 20 exposed, split 50\/30\/20/);
});

test('patch names: srm resolves, empty and none mean stock, unknown names and other images are refused', () => {
  assert.deepEqual(resolvePatches('srm'), ['srm']);
  assert.deepEqual(resolvePatches(' SRM , srm '), ['srm']);
  assert.deepEqual(resolvePatches(''), []);
  assert.deepEqual(resolvePatches(undefined), []);
  assert.deepEqual(resolvePatches('none'), []);
  assert.deepEqual(resolvePatches('srm', { image: PINNED_IMAGE }), ['srm']);
  assert.throws(() => resolvePatches('nope'), /Unknown Flagsmith patch "nope"/);
  assert.throws(() => resolvePatches('srm', { image: 'flagsmith/flagsmith:latest' }), /only apply to the pinned 2\.295\.2 image/);
  assert.deepEqual(resolvePatches('', { image: 'flagsmith/flagsmith:latest' }), []);
});

test('the srm override mounts the shipped patched file over the image copy, read-only, in both services', () => {
  const yml = readFileSync(FLAGSMITH_PATCHES.srm.file, 'utf8');
  const mounts = yml.match(/- \.\/patches\/srm\/services\.py:\/app\/experimentation\/services\.py:ro/g) ?? [];
  assert.equal(mounts.length, 2);
  const patched = new URL('../compose/patches/srm/services.py', import.meta.url);
  assert.ok(existsSync(patched));
  const src = readFileSync(patched, 'utf8');
  assert.match(src, /feature_segment__segment_id=experiment\.rollout_segment_id/);
  assert.doesNotMatch(src, /TODO: read the split from the percentage-split segment override/);
});

test('the tracer floor with the patch clears Flagsmith\'s 100-identity gate', () => {
  assert.ok(SRM_TRACER_FLOOR > SRM_MIN_IDENTITIES);
});
