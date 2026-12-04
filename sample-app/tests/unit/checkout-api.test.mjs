// Unit tests for the server-side checkout API (service/checkout-api.mjs). No Flagsmith needed:
// the SDK-level tests serve a recorded environment document through the SDK's `fetch` option.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Flagsmith } from '@flagsmith/nodejs';
import { flagsmithOptions, createCheckoutApi, startCheckoutApi, ENVIRONMENT_REFRESH_SECONDS } from '../../service/checkout-api.mjs';
import { PAYPAL_FLAG, CONVERSION_EVENT } from '../../public/lib/store.mjs';

const quiet = { level: 'silent' };
const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return silentLogger; }, ...quiet };

test('a server-side key turns on local evaluation with a 60 s document refresh', () => {
  const o = flagsmithOptions({ FLAGSMITH_SERVER_KEY: 'ser.abc', FLAGSMITH_ENVIRONMENT_KEY: 'client', FLAGSMITH_API_URL: 'http://x/api/v1/', FLAGSMITH_EVENTS_URL: 'http://x/api/' });
  assert.equal(o.environmentKey, 'ser.abc');
  assert.equal(o.enableLocalEvaluation, true);
  assert.equal(o.environmentRefreshIntervalSeconds, ENVIRONMENT_REFRESH_SECONDS);
  assert.equal(ENVIRONMENT_REFRESH_SECONDS, 60);
  assert.equal(o.enableEvents, true);
  assert.equal(o.eventProcessorConfig.eventsApiUrl, 'http://x/api/');
});

test('without a server-side key the API falls back to remote evaluation with the client key', () => {
  const o = flagsmithOptions({ FLAGSMITH_ENVIRONMENT_KEY: 'client' });
  assert.equal(o.environmentKey, 'client');
  assert.equal(o.enableLocalEvaluation, false);
});

function fakeClient(flag) {
  const calls = [];
  return {
    calls,
    async getExperimentFlag(...args) {
      calls.push(['getExperimentFlag', ...args]);
      return flag;
    },
    trackEvent(...args) {
      calls.push(['trackEvent', ...args]);
    },
    async close(...args) {
      calls.push(['close', ...args]);
    },
  };
}

async function withApi(client, fn) {
  const { server, stop } = startCheckoutApi({ env: {}, port: 0, client });
  await new Promise((r) => server.once('listening', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await stop();
  }
}

test('checkout options read the experiment flag for the shopper, with the country trait', async () => {
  const client = fakeClient({ enabled: true, variant: 'show-paypal' });
  await withApi(client, async (base) => {
    const res = await (await fetch(`${base}/checkout-options?user=u1&country=US`)).json();
    assert.deepEqual(res, { variant: 'show-paypal', methods: ['card', 'paypal'], shipping: 1295 });
    const ctl = fakeClient({ enabled: true, variant: 'control' });
    assert.equal((await (await createApiFetch(ctl, '/checkout-options?user=u2')).json()).variant, 'control');
    assert.deepEqual(ctl.calls[0], ['getExperimentFlag', PAYPAL_FLAG, 'u2', { country: 'gb' }]);
  });
  assert.deepEqual(client.calls[0], ['getExperimentFlag', PAYPAL_FLAG, 'u1', { country: 'us' }]);
});

test('an order records the conversion server-side under the same identity', async () => {
  const client = fakeClient(null);
  await withApi(client, async (base) => {
    const res = await fetch(`${base}/orders`, { method: 'POST', body: JSON.stringify({ user: 'u1' }) });
    assert.equal(res.status, 201);
    assert.equal((await fetch(`${base}/orders`, { method: 'POST', body: '{}' })).status, 400);
  });
  assert.deepEqual(client.calls.filter((c) => c[0] === 'trackEvent'), [['trackEvent', CONVERSION_EVENT, { identifier: 'u1' }]]);
});

test('stop() closes the SDK once (sending buffered events), then the server', async () => {
  const client = fakeClient(null);
  const { server, stop } = startCheckoutApi({ env: {}, port: 0, client });
  await new Promise((r) => server.once('listening', r));
  await Promise.all([stop(), stop()]);
  assert.deepEqual(client.calls, [['close', 5000]]);
  assert.equal(server.listening, false);
});

// A handler call without a socket, for the second client in one test.
async function createApiFetch(client, path) {
  const handler = createCheckoutApi(client);
  let status = 0;
  let body = '';
  const res = { writeHead: (s) => (status = s), end: (b) => (body = b) };
  await handler({ url: path, method: 'GET' }, res);
  return { status, json: async () => JSON.parse(body) };
}

// ---- the real SDK, evaluating locally from a recorded environment document ----

// Recorded from the throwaway instance after `headcount` seeded .headcount/experiment.json and
// started it (keys replaced). The experiment lives in the document as a segment override whose
// feature state carries metadata.experiment; that is what local evaluation reads.
const DOC = JSON.parse(readFileSync(new URL('./fixtures/environment-document.json', import.meta.url), 'utf8'));

function localSdk({ refresh } = {}) {
  const posted = [];
  const fetches = [];
  const fetchFn = async (url, init) => {
    const path = new URL(url).pathname;
    fetches.push(`${init?.method ?? 'GET'} ${path}`);
    if (path.endsWith('/environment-document/')) return new Response(JSON.stringify(DOC), { status: 200 });
    if (path.endsWith('/v1/events')) {
      posted.push(...JSON.parse(init.body).events);
      return new Response(JSON.stringify({ accepted: 1, rejected: [] }), { status: 202 });
    }
    return new Response('{}', { status: 404 });
  };
  const sdk = new Flagsmith({
    environmentKey: 'ser.test',
    apiUrl: 'http://flagsmith.test/api/v1/',
    enableLocalEvaluation: true,
    environmentRefreshIntervalSeconds: refresh ?? 60,
    enableEvents: true,
    eventProcessorConfig: { eventsApiUrl: 'http://flagsmith.test/api/', flushInterval: 0 },
    fetch: fetchFn,
    logger: silentLogger,
  });
  return { sdk, posted, fetches };
}

test('a locally evaluated experiment flag records an exposure, with no identity lookup', async () => {
  const { sdk, posted, fetches } = localSdk();
  const ids = Array.from({ length: 20 }, (_, i) => `shopper-${i}`);
  const variants = new Set();
  for (const id of ids) {
    const flag = await sdk.getExperimentFlag(PAYPAL_FLAG, id, { country: 'GB' });
    assert.equal(flag.experiment?.inExperiment, true, id);
    variants.add(flag.variant);
  }
  sdk.trackEvent(CONVERSION_EVENT, { identifier: ids[0] });
  await sdk.close(2000);
  assert.deepEqual([...variants].sort(), ['control', 'show-paypal']);
  assert.equal(fetches.filter((f) => f.includes('/identities/')).length, 0);
  assert.equal(fetches.filter((f) => f.endsWith('/environment-document/')).length, 1);
  const exposures = posted.filter((e) => e.event === '$flag_exposure');
  assert.equal(exposures.length, 20);
  assert.ok(exposures.every((e) => e.feature_name === PAYPAL_FLAG && ['control', 'show-paypal'].includes(e.value) && Number.isInteger(e.metadata.experiment_id)));
  assert.equal(posted.filter((e) => e.event === CONVERSION_EVENT).length, 1);
});

test('locally, a trait value outside the audience (lower-case gb) records no exposure', async () => {
  const { sdk, posted } = localSdk();
  for (const country of ['gb', 'IN']) {
    const flag = await sdk.getExperimentFlag(PAYPAL_FLAG, `shopper-${country}`, { country });
    assert.notEqual(flag.experiment?.inExperiment, true, country);
  }
  await sdk.close(2000);
  assert.equal(posted.filter((e) => e.event === '$flag_exposure').length, 0);
});

test('SDK 9.5.0: environmentRefreshIntervalSeconds 0 does not stop the refresh (0 || 60)', async () => {
  const { sdk } = localSdk({ refresh: 0 });
  assert.equal(sdk.environmentRefreshIntervalSeconds, 60);
  assert.ok(sdk.environmentDataPollingManager, 'the document is still polled every 60 s');
  await sdk.close(100);
});

test('events tracked after close() are dropped, which is why close() belongs on the real shutdown path', async () => {
  const { sdk, posted } = localSdk();
  await sdk.close(100);
  sdk.trackEvent(CONVERSION_EVENT, { identifier: 'late' });
  await sdk.flushEvents();
  assert.equal(posted.length, 0);
});
