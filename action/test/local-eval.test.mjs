// Server-side apps that evaluate flags locally: the server key the seed creates, the service
// started from the app's folder, and the cause finder when the proxy sees no identity lookups.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Flagsmith } from '../src/flagsmith.mjs';
import { startService } from '../src/http-driver.mjs';
import { tracerFacts } from '../src/proxy.mjs';
import { findCauses } from '../src/causes.mjs';

test('createServerKey posts a name to the environment api-keys endpoint and returns the ser. key', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push({ url: String(url), method: init.method, body: JSON.parse(init.body), auth: init.headers.authorization });
    return new Response(JSON.stringify({ id: 1, key: 'ser.abc', active: true, name: 'n' }), { status: 201 });
  });
  const fs = new Flagsmith('http://127.0.0.1:8300/', { token: 't0' });
  const out = await fs.createServerKey('ENVKEY', 'headcount-ci-server');
  assert.equal(out.key, 'ser.abc');
  assert.deepEqual(seen, [{ url: 'http://127.0.0.1:8300/api/v1/environments/ENVKEY/api-keys/', method: 'POST', body: { name: 'headcount-ci-server' }, auth: 'Token t0' }]);
});

test('the HTTP driver starts the service in the app folder and refuses a port that already answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-svc-'));
  const port = 18000 + Math.floor(Math.random() * 2000);
  writeFileSync(
    join(dir, 'svc.mjs'),
    `import http from 'node:http'; import { writeFileSync } from 'node:fs';
writeFileSync('started-here.txt', process.env.FLAGSMITH_SERVER_KEY ?? '');
http.createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1');\n`,
  );
  const journey = { start: 'node svc.mjs', ready: `http://127.0.0.1:${port}/health` };
  const stop = await startService(journey, { FLAGSMITH_SERVER_KEY: 'ser.k' }, { cwd: dir });
  try {
    assert.equal(readFileSync(join(dir, 'started-here.txt'), 'utf8'), 'ser.k');
    await assert.rejects(startService(journey, {}, { cwd: dir }), /already answers/);
  } finally {
    await stop();
  }
  // Stopped: the port no longer answers.
  const up = await fetch(journey.ready).then(() => true, () => false);
  assert.equal(up, false);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(existsSync(dir), false);
});

// A run of a locally evaluating service: the environment document read, no identity lookups,
// tracers whose conversions arrived but whose exposures never did.
function localEvalRun({ exposures }) {
  const tracers = ['hc-r-1', 'hc-r-2', 'hc-r-3'];
  const records = {
    lookups: [],
    other: [{ kind: 'other', status: 200, method: 'GET', path: '/api/v1/environment-document/' }],
    batches: [
      {
        status: 202,
        bytes: 400,
        rejected: [],
        events: tracers.flatMap((id, i) => [
          ...(exposures ? [{ event: '$flag_exposure', feature: 'paypal_button', identifier: id, value: 'control', timestamp: 1 + i }] : []),
          { event: 'checkout_completed', feature: null, identifier: id, value: null, timestamp: 10 + i },
        ]),
      },
    ],
  };
  const spec = { feature: { name: 'paypal_button' }, metrics: [{ name: 'Checkout Completion', event: 'checkout_completed' }], experiment: { rollout: {} } };
  const journal = tracers.map((tracer) => ({ tracer, arm: 'control', events: { checkout_completed: 1 } }));
  const verdict = { rows: [{ id: 'exposures', arm: 'control', status: 'fail' }], perArm: {}, arms: [] };
  const instance = { eventNames: ['checkout_completed'], variations: [{ key: 'show-paypal', value: 'show-paypal' }], segments: [{ name: 'PayPal markets', rules: [{ type: 'ALL', rules: [{ type: 'ANY', rules: [], conditions: [{ property: 'country', operator: 'IN', value: 'GB,US,DE' }] }], conditions: [] }] }] };
  const facts = tracerFacts(records, { feature: 'paypal_button', tracerPrefix: 'hc-r-' });
  return findCauses({ spec, verdict, records, facts, journal, instance, diff: [], tracerPrefix: 'hc-r-' });
}

test('with local evaluation, converted tracers that sent no exposure are named outside the rollout', () => {
  const causes = localEvalRun({ exposures: false });
  const c = causes.find((x) => x.id === 'outside-rollout');
  assert.ok(c, JSON.stringify(causes));
  assert.match(c.because, /3 tracers sent checkout_completed under their own identity but no exposure/);
  assert.match(c.because, /read the environment document 1 time and made no identity lookups/);
  assert.match(c.because, /trait country/);
});

test('with local evaluation and exposures present, that cause is not named', () => {
  assert.equal(localEvalRun({ exposures: true }).some((x) => x.id === 'outside-rollout'), false);
});
