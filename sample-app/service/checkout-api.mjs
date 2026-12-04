// Kiln & Co. checkout API: the same experiment, decided on the server with @flagsmith/nodejs.
// Used to exercise Headcount's HTTP driver (.headcount/journey.json).
//
//   GET  /checkout-options?user=<id>&country=GB   decides the payment methods for this shopper
//                                                 from paypal_button and records the exposure
//   POST /orders { user }                         records checkout_completed for the shopper
//
// With a server-side key the flag is evaluated locally: the SDK downloads the environment
// document once, refreshes it every 60 s, and answers getExperimentFlag() without an HTTP call.
// The exposure is still recorded: getExperimentFlag() buffers a $flag_exposure event when the
// locally evaluated flag says the shopper is in the experiment, and the event processor posts it
// to /api/v1/events with the conversions. close() on shutdown sends whatever is still buffered.
//
// Environment: PORT_API (default 8320), FLAGSMITH_API_URL, FLAGSMITH_EVENTS_URL,
// FLAGSMITH_SERVER_KEY (ser.*, local evaluation), FLAGSMITH_ENVIRONMENT_KEY (client key, used
// for remote evaluation per request when no server key is set).

import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Flagsmith } from '@flagsmith/nodejs';
import { PAYPAL_FLAG, CONVERSION_EVENT, paymentMethods } from '../public/lib/store.mjs';

/** How often the locally held environment document is refreshed, in seconds. */
export const ENVIRONMENT_REFRESH_SECONDS = 60;

/** SDK options from the environment: local evaluation whenever a server-side key is given. */
export function flagsmithOptions(env = process.env) {
  const serverKey = env.FLAGSMITH_SERVER_KEY || '';
  const local = serverKey.startsWith('ser.');
  return {
    environmentKey: local ? serverKey : env.FLAGSMITH_ENVIRONMENT_KEY,
    apiUrl: env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1/',
    enableLocalEvaluation: local,
    environmentRefreshIntervalSeconds: ENVIRONMENT_REFRESH_SECONDS,
    enableEvents: true,
    eventProcessorConfig: {
      eventsApiUrl: env.FLAGSMITH_EVENTS_URL ?? 'http://localhost:8000/api/',
      flushInterval: 10_000,
    },
  };
}

// Shipping rates are keyed by lower-case country code, so codes are normalised on the way in.
const SHIPPING_PENCE = { gb: 495, us: 1295, de: 895 };
const normaliseCountry = (code) => (code ?? 'GB').trim().toLowerCase();

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** The request handler, given a Flagsmith client (the real SDK, or a stand-in in unit tests). */
export function createCheckoutApi(flagsmith) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/health') return json(res, 200, { ok: true });
      if (url.pathname === '/checkout-options' && req.method === 'GET') {
        const user = url.searchParams.get('user');
        if (!user) return json(res, 400, { detail: 'user is required' });
        const country = normaliseCountry(url.searchParams.get('country'));
        // Evaluated locally with a server-side key; records the exposure for this shopper.
        const flag = await flagsmith.getExperimentFlag(PAYPAL_FLAG, user, { country });
        const methods = paymentMethods(flag);
        return json(res, 200, { variant: methods.includes('paypal') ? 'show-paypal' : 'control', methods, shipping: SHIPPING_PENCE[country] ?? null });
      }
      if (url.pathname === '/orders' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const { user } = JSON.parse(body || '{}');
        if (!user) return json(res, 400, { detail: 'user is required' });
        flagsmith.trackEvent(CONVERSION_EVENT, { identifier: user });
        return json(res, 201, { ok: true });
      }
      return json(res, 404, { detail: 'not found' });
    } catch (err) {
      return json(res, 500, { detail: err.message });
    }
  };
}

/** Start the API. Returns { server, flagsmith, stop }; stop() sends buffered events, then closes. */
export function startCheckoutApi({ env = process.env, port = Number(env.PORT_API ?? 8320), client } = {}) {
  const flagsmith = client ?? new Flagsmith(flagsmithOptions(env));
  const server = http.createServer(createCheckoutApi(flagsmith));
  server.listen(port, '127.0.0.1');
  let stopping = null;
  const stop = () =>
    (stopping ??= (async () => {
      // Stops the environment document refresh and posts every buffered exposure and conversion.
      await flagsmith.close(5000);
      await new Promise((r) => server.close(() => r()));
    })());
  return { server, flagsmith, stop };
}

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(fileURLToPath(import.meta.url), resolve(process.argv[1]))) {
  const { server, stop } = startCheckoutApi();
  server.on('listening', () => console.log(`checkout API on http://127.0.0.1:${server.address().port}`));
  const shutdown = async () => {
    await stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
