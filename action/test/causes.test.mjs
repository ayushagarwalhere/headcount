import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closestEventName, editDistance, segmentTraitKeys } from '../src/causes.mjs';
import { parseUnifiedDiff, findInDiff } from '../src/diff.mjs';
import { when } from '../src/http-driver.mjs';
import { diffSpecs, portableRules } from '../src/export.mjs';

test('the closest event name finds case and separator changes', () => {
  assert.equal(closestEventName('checkout_completed', ['$flag_exposure', 'checkoutCompleted']), 'checkoutCompleted');
  assert.equal(closestEventName('checkout_completed', ['$flag_exposure', 'checkout_complete']), 'checkout_complete');
  assert.equal(closestEventName('checkout_completed', ['$flag_exposure']), null);
  assert.equal(editDistance('kitten', 'sitting'), 3);
});

test('segment trait keys are read from nested rules', () => {
  const seg = { rules: [{ type: 'ALL', conditions: [], rules: [{ type: 'ANY', rules: [], conditions: [{ property: 'country', operator: 'IN', value: 'GB' }] }] }] };
  assert.deepEqual(segmentTraitKeys(seg), ['country']);
});

const PATCH = `diff --git a/public/lib/store.mjs b/public/lib/store.mjs
--- a/public/lib/store.mjs
+++ b/public/lib/store.mjs
@@ -3,7 +3,7 @@
 export const PAYPAL_FLAG = 'paypal_button';
 export const PAYPAL_VARIATION = 'show-paypal';
-export const CONVERSION_EVENT = 'checkout_completed';
+export const CONVERSION_EVENT = 'checkoutCompleted';

 export const PRODUCTS = [
`;

test('diff lines carry their line number in the new file', () => {
  const lines = parseUnifiedDiff(PATCH);
  const add = lines.find((l) => l.kind === 'add');
  assert.equal(add.file, 'public/lib/store.mjs');
  assert.equal(add.line, 5);
  assert.equal(findInDiff(lines, ['checkoutCompleted']).line, 5);
  assert.equal(lines.find((l) => l.kind === 'del').line, 5);
});

test('git zero-context diffs parse', () => {
  const lines = parseUnifiedDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -10,0 +11,2 @@\n+one\n+two\n');
  assert.deepEqual(lines.map((l) => l.line), [11, 12]);
});

test('journey conditions', () => {
  assert.equal(when('n % 4 != 0', 4), false);
  assert.equal(when('n % 4 != 0', 5), true);
  assert.equal(when('', 1), true);
});

test('drift lists every changed field', () => {
  assert.deepEqual(diffSpecs({ a: { b: 10, c: 1 } }, { a: { b: 100, c: 1 } }), ['a.b: 10 -> 100']);
  assert.deepEqual(portableRules([{ id: 3, type: 'ALL', rules: [], conditions: [{ id: 9, property: 'p', operator: 'EQUAL', value: 'x' }] }]), [
    { type: 'ALL', rules: [], conditions: [{ property: 'p', operator: 'EQUAL', value: 'x' }] },
  ]);
});
