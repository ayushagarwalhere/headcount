// Scenarios from the independent review, each built on the real recorded clean run
// (test/fixtures/clean-run.json), with Flagsmith's payloads or the proxy record changed to model
// one situation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFixture, replay } from './replay.mjs';
import { closestEventName } from '../src/causes.mjs';
import { annotations } from '../src/report.mjs';

const clean = loadFixture('clean-run');
const metric0 = (f) => f.flagsmith.results.payload.metrics[0];
const tracerArm = (f) => new Map(f.journal.filter((j) => !j.provisional).map((j) => [j.tracer, j.arm]));

test('the recorded clean run passes, and its upstream 502s mark journeys unfinished, not out of the rollout', () => {
  const { verdict, sent } = replay(clean);
  assert.equal(verdict.passed, true);
  assert.ok(sent.unfinished > 0);
});

test('H1: a guardrail metric the tests never fire is reported, not asserted', () => {
  const { verdict } = replay(clean, (f) => {
    const g = { id: 2, name: 'Refund requests', event: 'refund_requested', aggregation: 'occurrence', direction: 'down', expected_direction: 'not_increase' };
    f.spec.metrics.push(g);
    f.flagsmith.metrics.push(g);
    f.flagsmith.results.payload.metrics.push({ metric_id: 2, variants: { control: { n: 76, sum: 0, sum_squares: 0 }, 'show-paypal': { n: 75, sum: 0, sum_squares: 0 } }, inference: {} });
  });
  assert.equal(verdict.passed, true);
  const row = verdict.rows.find((r) => r.metric === 'Refund requests');
  assert.equal(row.status, 'info');
  assert.match(row.text, /not exercised/);
});

test('H1: a journal that declares an event with 0 asserts it stays at 0', () => {
  const declare = (f) => {
    f.journal = f.journal.map((j) => (j.provisional ? j : { ...j, events: { ...j.events, refund_requested: 0 } }));
    const g = { id: 2, name: 'Refund requests', event: 'refund_requested', aggregation: 'occurrence' };
    f.spec.metrics.push(g);
    f.flagsmith.metrics.push(g);
    f.flagsmith.results.payload.metrics.push({ metric_id: 2, variants: { control: { n: 76, sum: 20, sum_squares: 20 }, 'show-paypal': { n: 75, sum: 0, sum_squares: 0 } }, inference: {} });
  };
  const { verdict } = replay(clean, declare);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.rows.find((r) => r.metric === 'Refund requests' && r.arm === 'control').status, 'fail');
});

test('M1: Count rows stored twice by Flagsmith but sent once fail (upper bound from the proxy)', () => {
  const { verdict } = replay(clean, (f) => {
    f.spec.metrics[0].aggregation = 'count';
    f.flagsmith.metrics[0].aggregation = 'count';
    for (const v of Object.values(metric0(f).variants)) v.sum *= 2;
  });
  assert.equal(verdict.passed, false);
});

test('M1: an app that fires the conversion twice per order fails with a "sent N where the tests fired M" line', () => {
  const { verdict } = replay(clean, (f) => {
    f.spec.metrics[0].aggregation = 'count';
    f.flagsmith.metrics[0].aggregation = 'count';
    for (const b of f.records.batches) {
      const extra = b.events.filter((e) => e.event === 'checkout_completed').map((e) => ({ ...e, timestamp: `${e.timestamp}+1` }));
      b.events.push(...extra);
    }
    for (const v of Object.values(metric0(f).variants)) v.sum *= 2;
  });
  assert.equal(verdict.passed, false);
  assert.ok(verdict.rows.some((r) => r.status === 'fail' && /the app sent/.test(r.text)));
});

test('M1: an SDK retry (same event resent) is allowed for Count', () => {
  const { verdict } = replay(clean, (f) => {
    f.spec.metrics[0].aggregation = 'count';
    f.flagsmith.metrics[0].aggregation = 'count';
    const first = f.records.batches.find((b) => b.status >= 200 && b.status < 300 && b.events.some((e) => e.event === 'checkout_completed'));
    f.records.batches.push(structuredClone(first));
    const ev = first.events.find((e) => e.event === 'checkout_completed');
    metric0(f).variants[tracerArm(f).get(ev.identifier)].sum += 1;
  });
  assert.equal(verdict.passed, true);
});

test('M2: exposures from identities that are not tracers do not fail the run', () => {
  const { verdict } = replay(clean, (f) => {
    f.flagsmith.exposures.payload.timeseries.points[0].new_identities.control += 8;
    for (let i = 1; i <= 8; i++) {
      f.records.batches.push({ kind: 'batch', at: 1, status: 202, bytes: 100, events: [{ event: '$flag_exposure', feature: 'paypal_button', identifier: `e2e-admin-${i}`, value: 'control' }], accepted: 1, rejected: [] });
    }
  });
  assert.equal(verdict.passed, true);
  assert.equal(verdict.rows.find((r) => r.id === 'other-identities').status, 'info');
});

test('M3 and H2: a rename in the PayPal arm only names event-name for that arm and nothing else', () => {
  const { verdict, causes } = replay(clean, (f) => {
    const arms = tracerArm(f);
    for (const b of f.records.batches) {
      for (const e of b.events) if (e.event === 'checkout_completed' && arms.get(e.identifier) === 'show-paypal') e.event = 'checkoutCompleted';
    }
    metric0(f).variants['show-paypal'].sum = 0;
    f.instance = { eventNames: ['$flag_exposure', 'checkout_completed', 'checkoutCompleted'], variations: [{ key: 'show-paypal', value: 'show-paypal' }], segments: [] };
  });
  assert.equal(verdict.passed, false);
  assert.deepEqual(causes.map((c) => c.id), ['event-name']);
  assert.equal(causes[0].because, 'Metric expects checkout_completed, app sends checkoutCompleted in variation show-paypal.');
});

test('L2: an unrelated event is never offered as the rename', () => {
  assert.equal(closestEventName('checkout_completed', ['page_view']), null);
  assert.equal(closestEventName('checkout_completed', ['checkoutCompleted']), 'checkoutCompleted');
});

test('L1: a Sum journey whose event never left the page is named not-flushed', () => {
  const { causes } = replay(clean, (f) => {
    f.spec.metrics[0] = { name: 'Revenue', event: 'revenue', aggregation: 'sum' };
    f.flagsmith.metrics[0] = { id: 1, ...f.spec.metrics[0] };
    f.journal = f.journal.map((j) => (j.provisional ? j : { ...j, events: j.events.checkout_completed ? { revenue: { count: 1, value: 24 } } : {} }));
    for (const b of f.records.batches) b.events = b.events.filter((e) => e.event !== 'checkout_completed');
    for (const v of Object.values(metric0(f).variants)) v.sum = 0;
    f.instance = { eventNames: ['$flag_exposure'], variations: [{ key: 'show-paypal' }], segments: [] };
  });
  assert.deepEqual(causes.map((c) => c.id), ['not-flushed']);
});

test('L3: a quarantine-only failure still annotates with a message', () => {
  const { verdict } = replay(clean, (f) => {
    f.flagsmith.exposures.payload.excluded_identities = 1;
  });
  assert.equal(verdict.passed, false);
  const [line] = annotations({ verdict, causes: [] }, { experimentFile: '.headcount/experiment.json' });
  assert.match(line, /::1 quarantined identity$/);
});

test('M7: the replay dedupes the journal like the live path', () => {
  const { verdict } = replay(clean, (f) => {
    f.flagsmith.exposures.payload.timeseries.points[0].new_identities.control += 100;
  });
  assert.equal(verdict.passed, false);
});
