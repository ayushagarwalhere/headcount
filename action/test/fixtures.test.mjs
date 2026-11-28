// Replays recorded runs: Flagsmith's real exposures and results payloads, the proxy record and
// the tests' journal from live runs against Flagsmith 2.295.2, through the same steps run.mjs
// takes (test/replay.mjs). Fixtures are written by test/record-fixture.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { loadFixture, replay } from './replay.mjs';

const files = readdirSync(new URL('./fixtures/', import.meta.url)).filter((f) => f.endsWith('.json'));

for (const file of files) {
  const fx = loadFixture(file.replace(/\.json$/, ''));
  test(`recorded run: ${fx.name}`, () => {
    const { verdict, causes } = replay(fx);
    assert.equal(verdict.passed, fx.expect.passed, 'verdict differs from the live run');
    if (verdict.passed) return;
    for (const id of fx.expect.causes) assert.ok(causes.some((c) => c.id === id), `expected cause ${id}, got ${causes.map((c) => c.id)}`);
    if (fx.patch) assert.ok(causes.some((c) => c.location), 'no cause points at a changed line');
  });
}

test('there are recorded fixtures to replay', () => {
  assert.ok(files.length > 0);
});
