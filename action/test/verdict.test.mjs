import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, exposuresByVariant, armsOf, armHeadline, failingArms } from '../src/verdict.mjs';
import { sentFromJournal, tracersNeeded, armShares } from '../src/driver.mjs';

const spec = {
  feature: { name: 'paypal_button', variations: [{ key: 'show-paypal', value: 'show-paypal' }] },
  experiment: { name: 'PayPal', rollout: { rollout_percentage: 10, split: { 'show-paypal': 50 } } },
  metrics: [{ name: 'Checkout Completion', event: 'checkout_completed', aggregation: 'occurrence' }],
};
const metrics = [{ id: 1, ...spec.metrics[0] }];

// Payload shapes exactly as Flagsmith 2.295.2 returned them (see test/fixtures for full runs).
function payloads({ exposed, conv, excluded = 0, srm = null }) {
  return {
    exposures: {
      payload: {
        timeseries: { points: [{ bucket: 'redacted', new_identities: exposed }], granularity: 'hour' },
        excluded_identities: excluded,
      },
    },
    results: {
      payload: {
        metrics: [
          {
            variants: Object.fromEntries(Object.entries(exposed).map(([k, n]) => [k, { n, sum: conv[k] ?? 0, sum_squares: conv[k] ?? 0 }])),
            inference: { 'show-paypal': null },
            metric_id: 1,
            conversions_timeseries: null,
          },
        ],
        srm_p_value: srm,
        exposures_timeseries: { points: [], granularity: 'hour' },
      },
    },
  };
}

function journal(control, paypal, convControl, convPaypal) {
  const out = [];
  for (let i = 0; i < control; i++) out.push({ tracer: `c${i}`, arm: 'control', events: i < convControl ? { checkout_completed: 1 } : {} });
  for (let i = 0; i < paypal; i++) out.push({ tracer: `p${i}`, arm: 'show-paypal', events: i < convPaypal ? { checkout_completed: 1 } : {} });
  return out;
}

test('a clean run passes and the sample-ratio row is informational', () => {
  const sent = sentFromJournal(journal(70, 66, 52, 50));
  const v = judge({ spec, sent, flagsmith: { ...payloads({ exposed: { control: 70, 'show-paypal': 66 }, conv: { control: 52, 'show-paypal': 50 } }), metrics } });
  assert.equal(v.passed, true);
  const srm = v.rows.find((r) => r.id === 'sample-ratio');
  assert.equal(srm.status, 'info');
  assert.match(srm.text, /8798/);
});

test('conversions missing from one arm fail that arm with the exact numbers', () => {
  const sent = sentFromJournal(journal(70, 66, 52, 50));
  const v = judge({ spec, sent, flagsmith: { ...payloads({ exposed: { control: 70, 'show-paypal': 66 }, conv: { control: 52, 'show-paypal': 0 } }), metrics } });
  assert.equal(v.passed, false);
  assert.deepEqual(failingArms(v), ['show-paypal']);
  const row = v.rows.find((r) => r.id === 'conversions' && r.arm === 'show-paypal');
  assert.equal(row.expected, 50);
  assert.equal(row.counted, 0);
  assert.equal(armHeadline(v, 'show-paypal'), 'variation show-paypal: 66 exposures counted of 66 sent, 0 of 50 Checkout Completion counted.');
});

test('an arm with no exposures fails both the exposure and results checks', () => {
  const sent = sentFromJournal(journal(70, 66, 52, 50));
  const v = judge({ spec, sent, flagsmith: { ...payloads({ exposed: { control: 70 }, conv: { control: 52 } }), metrics } });
  const failed = v.rows.filter((r) => r.status === 'fail').map((r) => `${r.id}:${r.arm}`);
  assert.deepEqual(failed, ['exposures:show-paypal', 'results:show-paypal', 'conversions:show-paypal']);
});

test('quarantined identities fail the run', () => {
  const sent = sentFromJournal(journal(70, 66, 52, 50));
  const v = judge({ spec, sent, flagsmith: { ...payloads({ exposed: { control: 70, 'show-paypal': 66 }, conv: { control: 52, 'show-paypal': 50 }, excluded: 3 }), metrics } });
  assert.equal(v.rows.find((r) => r.id === 'quarantine').status, 'fail');
});

test('a Flagsmith that returned nothing fails every check rather than passing', () => {
  const sent = sentFromJournal(journal(70, 66, 52, 50));
  const v = judge({ spec, sent, flagsmith: { exposures: { payload: null }, results: { payload: null }, metrics } });
  assert.equal(v.passed, false);
  assert.equal(v.rows.filter((r) => r.status === 'pass').length, 0);
});

test('an unkeyed variation is an arm that cannot be counted', () => {
  const unkeyed = { ...spec, feature: { ...spec.feature, variations: [{ key: null, value: 'show-paypal' }] } };
  const arms = armsOf(unkeyed);
  assert.equal(arms[1].unkeyed, true);
  const sent = sentFromJournal(journal(136, 0, 102, 0));
  const v = judge({ spec: unkeyed, sent, flagsmith: { ...payloads({ exposed: { control: 70 }, conv: { control: 52 } }), metrics } });
  assert.equal(v.passed, false);
});

test('unfinished journeys widen the accepted range upward only', () => {
  const j = [
    ...journal(70, 66, 52, 50),
    { tracer: 'x1', arm: 'show-paypal', provisional: true },
    { tracer: 'x2', arm: null, provisional: true },
  ];
  const sent = sentFromJournal(j);
  assert.equal(sent.perArm['show-paypal'].unfinished, 2);
  assert.equal(sent.perArm.control.unfinished, 1);
  const ok = judge({ spec, sent, flagsmith: { ...payloads({ exposed: { control: 71, 'show-paypal': 68 }, conv: { control: 52, 'show-paypal': 51 } }), metrics } });
  assert.equal(ok.passed, true);
  const tooMany = judge({ spec, sent, flagsmith: { ...payloads({ exposed: { control: 73, 'show-paypal': 66 }, conv: { control: 52, 'show-paypal': 50 } }), metrics } });
  assert.equal(tooMany.passed, false);
  const tooFew = judge({ spec, sent, flagsmith: { ...payloads({ exposed: { control: 70, 'show-paypal': 65 }, conv: { control: 52, 'show-paypal': 50 } }), metrics } });
  assert.equal(tooFew.passed, false);
});

test('exposures are summed across time buckets', () => {
  assert.deepEqual(
    exposuresByVariant({ timeseries: { points: [{ new_identities: { control: 2, a: 1 } }, { new_identities: { control: 3 } }] } }),
    { control: 5, a: 1 },
  );
});

test('count and sum metrics compare event counts and values', () => {
  const s2 = { ...spec, metrics: [{ name: 'Revenue', event: 'purchase', aggregation: 'sum' }] };
  const sent = sentFromJournal([
    { tracer: 'a', arm: 'control', events: { purchase: { count: 1, value: 20 } } },
    { tracer: 'b', arm: 'show-paypal', events: { purchase: { count: 1, value: 30.5 } } },
  ]);
  const p = payloads({ exposed: { control: 1, 'show-paypal': 1 }, conv: { control: 20, 'show-paypal': 30.5 } });
  const v = judge({ spec: s2, sent, flagsmith: { ...p, metrics: [{ id: 1, ...s2.metrics[0] }] } });
  assert.equal(v.rows.filter((r) => r.id === 'conversions').every((r) => r.status === 'pass'), true);
});

test('tracer count keeps every arm above the floor with margin', () => {
  const n = tracersNeeded(spec, 60);
  assert.ok(n * 0.5 - 3 * Math.sqrt(n * 0.25) >= 60);
  assert.deepEqual(armShares(spec), { 'show-paypal': 0.5, control: 0.5 });
});
