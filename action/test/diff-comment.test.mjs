// The cause location must point at the code that changed, not at a comment that mentions it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findInDiff } from '../src/diff.mjs';

test('a code line wins over an earlier comment that names the same event', () => {
  const lines = [
    { kind: 'add', file: 'public/app.mjs', line: 2, text: '// metric event `checkoutCompleted`.' },
    { kind: 'add', file: 'public/lib/store.mjs', line: 5, text: "export const CONVERSION_EVENT = 'checkoutCompleted';" },
  ];
  const hit = findInDiff(lines, ['checkoutCompleted']);
  assert.equal(hit.file, 'public/lib/store.mjs');
  assert.equal(hit.line, 5);
});

test('a comment is still found when it is the only match', () => {
  const lines = [{ kind: 'add', file: 'a.mjs', line: 1, text: '  // checkoutCompleted' }];
  assert.equal(findInDiff(lines, ['checkoutCompleted']).line, 1);
});
