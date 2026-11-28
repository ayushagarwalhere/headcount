// The shelf's pot profiles hold what the product text says they hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORMS, innerVolume, capacityMl, silhouette } from '../../public/lib/forms.mjs';

const within = (x, target, tol) => Math.abs(x - target) <= target * tol;

test('mug holds 350 ml within 1%', () => {
  assert.ok(within(capacityMl('mug'), 350, 0.01), `${capacityMl('mug')} ml`);
});

test('jug holds 600 ml within 1%', () => {
  assert.ok(within(capacityMl('jug'), 600, 0.01), `${capacityMl('jug')} ml`);
});

test('bowl rim is 180 mm across and 62 mm high, on a 34 mm foot ring 6 mm tall', () => {
  const b = FORMS.bowl;
  assert.equal(b.rim * 2, 180);
  assert.equal(b.height, 62);
  assert.deepEqual(b.profile.slice(0, 2), [[34, 0], [34, 6]]);
});

test('a thicker wall holds less, so the solved wall is unique', () => {
  const f = FORMS.mug;
  assert.ok(innerVolume(f, f.wall + 1) < innerVolume(f, f.wall));
});

test('silhouettes are closed paths for every product', () => {
  for (const id of Object.keys(FORMS)) assert.match(silhouette(id).d, /^M.*Z$/);
});
