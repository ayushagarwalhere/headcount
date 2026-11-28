// The tracer protocol helper: which tracer numbers a run drives and the identity each signs in as.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tracers, tracer } from '../e2e/headcount.mjs';

test('outside Headcount there is one ordinary shopper', () => {
  assert.deepEqual(tracers({}), [1]);
  assert.deepEqual(tracer(1, {}), { n: 1, id: 'shopper-1' });
});

test('HEADCOUNT_TRACERS tests, numbered after HEADCOUNT_OFFSET', () => {
  const env = { HEADCOUNT_RUN: 'ab12cd', HEADCOUNT_TRACERS: '4', HEADCOUNT_OFFSET: '52' };
  assert.deepEqual(tracers(env), [53, 54, 55, 56]);
  assert.equal(tracer(53, env).id, 'hc-ab12cd-53');
});

test('every tracer in a run is a distinct identity', () => {
  const env = { HEADCOUNT_RUN: 'r1', HEADCOUNT_TRACERS: '52' };
  const ids = tracers(env).map((n) => tracer(n, env).id);
  assert.equal(new Set(ids).size, 52);
  assert.equal(ids[0], 'hc-r1-1');
  assert.equal(ids[51], 'hc-r1-52');
});

test('a top-up round never reuses an earlier round\'s numbers', () => {
  const first = tracers({ HEADCOUNT_RUN: 'r', HEADCOUNT_TRACERS: '10', HEADCOUNT_OFFSET: '0' });
  const second = tracers({ HEADCOUNT_RUN: 'r', HEADCOUNT_TRACERS: '6', HEADCOUNT_OFFSET: '10' });
  assert.equal(first.filter((n) => second.includes(n)).length, 0);
});

test('a bad or missing count drives nothing rather than guessing', () => {
  assert.deepEqual(tracers({ HEADCOUNT_RUN: 'r', HEADCOUNT_TRACERS: 'x' }), []);
  assert.deepEqual(tracers({ HEADCOUNT_RUN: 'r', HEADCOUNT_TRACERS: '0' }), []);
});

test('the repeatEach style still works with a testInfo', () => {
  const env = { HEADCOUNT_RUN: 'r', HEADCOUNT_OFFSET: '5' };
  assert.deepEqual(tracer({ repeatEachIndex: 2 }, env), { n: 8, id: 'hc-r-8' });
});
