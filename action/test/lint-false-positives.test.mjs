// Regressions for the lint false positives found on public repositories (docs/real-world.md)
// and on a pull request: code shaped like what fooled lint, and the result it must give now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lintSources, parser } from '../src/lint.mjs';
import { lintSourcesWithoutExport } from '../src/lint-source.mjs';

const SPEC = {
  version: 1,
  feature: { name: 'paypal_button', control_value: 'card-only', variations: [{ key: 'show-paypal', value: 'show-paypal' }] },
  experiment: { name: 'PayPal', rollout: { enabled: true, rollout_percentage: 10, split: { 'show-paypal': 50 } } },
  metrics: [{ name: 'Checkout Completion', event: 'checkout_completed', aggregation: 'occurrence' }],
  segments: [],
};

const STORE = `export const FLAG = 'paypal_button';
export const EVENT = 'checkout_completed';
`;

const APP = `import flagsmith from 'flagsmith';
import { FLAG, EVENT } from './store.mjs';

async function signIn(user) {
  await flagsmith.identify(user.id, { country: user.country });
}

async function openCheckout() {
  const flag = flagsmith.getExperimentFlag(FLAG);
  render(flag);
  await flagsmith.flushEvents();
}

async function pay(method) {
  flagsmith.trackEvent(EVENT);
  await flagsmith.flushEvents();
}
`;

const SERVICE = `import { Flagsmith } from '@flagsmith/nodejs';
import { FLAG, EVENT } from '../src/store.mjs';
const flagsmith = new Flagsmith({ environmentKey: process.env.KEY, enableEvents: true });
export async function options(user, country) {
  return flagsmith.getExperimentFlag(FLAG, user, { country });
}
export function order(user) {
  flagsmith.trackEvent(EVENT, { identifier: user });
}
process.on('SIGTERM', () => flagsmith.close(5000));
`;

const files = (over = {}) =>
  Object.entries({ 'src/store.mjs': STORE, 'src/app.mjs': APP, 'service/api.mjs': SERVICE, ...over })
    .filter(([, t]) => t != null)
    .map(([rel, text]) => ({ rel, text }));
const run = (over, spec = SPEC) => lintSources({ spec, specFile: { rel: '.headcount/experiment.json', text: JSON.stringify(spec, null, 2) }, files: files(over) });
const rules = (r) => r.findings.map((f) => `${f.level}:${f.rule}`);

// ---- 1. who is the SDK ----------------------------------------------------------------------

// The app's own analytics helper named trackEvent (GoatCounter-style), used without a receiver.
const ANALYTICS = `export function trackEvent(name, props) {
  window.goatcounter?.count({ path: name, event: true, ...props });
}
`;
// A dashboard-style API object whose trackEvent and identify forward to Google Analytics and
// Amplitude, used through a receiver.
const API = `import * as amplitude from '@amplitude/analytics-browser';
const API = {
  trackEvent(data) {
    window.gtag?.('event', data.event);
  },
  identify(id, user) {
    if (user) amplitude.identify(new amplitude.Identify().set('email', user.email));
  },
};
export default API;
`;
const PAGES = `import { trackEvent } from './analytics';
import API from './api';
export function Header({ user }) {
  trackEvent('menu_opened');
  API.trackEvent({ event: 'Header viewed' });
  if (user) API.identify(user.id, user);
  return null;
}
`;

test('sdk: an app analytics wrapper with its own trackEvent / identify is not Flagsmith', () => {
  const r = run({ 'src/analytics.ts': ANALYTICS, 'src/api.ts': API, 'src/pages.tsx': PAGES });
  assert.deepEqual(r.findings, []);
  // with no flush anywhere in the client either, still nothing: none of these are the SDK
  const noFlush = run({ 'src/app.mjs': APP.replaceAll('  await flagsmith.flushEvents();\n', ''), 'src/analytics.ts': ANALYTICS, 'src/api.ts': API, 'src/pages.tsx': PAGES });
  assert.ok(noFlush.findings.every((f) => f.location.file === 'src/app.mjs'), JSON.stringify(noFlush.findings.map((f) => f.location)));
  const src = lintSourcesWithoutExport({ files: files({ 'src/analytics.ts': ANALYTICS, 'src/api.ts': API, 'src/pages.tsx': PAGES }) });
  assert.deepEqual(src.findings, []);
});

test('sdk: names bound to Flagsmith still count (import alias, require, createFlagsmithInstance, a flagsmith module)', () => {
  const cases = {
    'src/a.mjs': "import fs from 'flagsmith';\nexport function a() { fs.trackEvent('x'); }\n",
    'src/b.cjs': "const sdk = require('flagsmith-nodejs');\nfunction b() { sdk.trackEvent('x'); }\n",
    'src/c.mjs': "import { createFlagsmithInstance } from 'flagsmith/isomorphic';\nconst client = createFlagsmithInstance();\nexport function c() { client.trackEvent('x'); }\n",
    'src/d.mjs': "import { trackEvent } from './lib/flagsmith';\nexport function d() { trackEvent('x'); }\n",
  };
  const r = run({ 'src/app.mjs': APP.replaceAll('  await flagsmith.flushEvents();\n', ''), ...cases });
  const flagged = r.findings.filter((f) => f.rule === 'no-flush').map((f) => f.location.file).sort();
  assert.deepEqual(flagged.filter((f) => f !== 'src/app.mjs'), ['src/a.mjs', 'src/b.cjs', 'src/c.mjs', 'src/d.mjs']);
});

test('sdk: escape hatch, a receiver the experiment flag is read through is the SDK in that file', () => {
  const app = APP.replace("import flagsmith from 'flagsmith';\n", "import { client } from './sdk-setup';\n").replaceAll('flagsmith.', 'client.');
  let r = run({ 'src/app.mjs': app });
  assert.deepEqual(r.findings, []);
  r = run({ 'src/app.mjs': app.replace('  client.trackEvent(EVENT);\n  await client.flushEvents();\n', '  await client.logout();\n  client.trackEvent(EVENT);\n  await client.flushEvents();\n') });
  assert.deepEqual(rules(r), ['error:reset-before-event']);
  // without the flag read through it, `client` is someone else's client
  r = run({ 'src/app.mjs': app.replace('client.getExperimentFlag(FLAG)', 'readFlag(FLAG)').replace('  client.trackEvent(EVENT);\n', '  await client.logout();\n  client.trackEvent(EVENT);\n') });
  assert.ok(!rules(r).includes('error:reset-before-event'));
});

// ---- 2. a TypeScript method definition is not a call ------------------------------------------

const TS_API = `import flagsmith from 'flagsmith';
const API = {
  reset(): void {
    flagsmith.logout();
  },
  trackEvent(data: { event: string; extra?: Record<string, string> }): void {
    window.gtag?.('event', data.event);
  },
};
export class Tracker {
  private async identify(user: string): Promise<void> {
    await flagsmith.identify(user);
  }
  public trackEvent(name: string): void {
    window.gtag?.('event', name);
  }
}
export default API;
`;

test('calls: `trackEvent(data: X): void {` and other typed members are definitions', () => {
  const file = parser.makeFile('src/api.ts', TS_API);
  assert.deepEqual(parser.findCalls(file, ['trackEvent']), []);
  assert.deepEqual(parser.findCalls(file, ['identify']).map((c) => c.receiver), ['flagsmith']);
  assert.deepEqual(parser.findCalls(file, ['logout']).map((c) => c.receiver), ['flagsmith']);
  const r = run({ 'src/api.ts': TS_API });
  assert.deepEqual(r.findings, []);
});

test('calls: a call followed by `:` in a ternary or a case label is still a call', () => {
  const file = parser.makeFile('src/x.ts', "const a = ok ? trackEvent('x') : skip();\nswitch (k) { case trackEvent('y'): { break; } }\nconst o = { k: ok ? trackEvent('z') : { n: 1 } };\n");
  assert.equal(parser.findCalls(file, ['trackEvent']).length, 3);
});

// ---- 3. an event name passed through a constants object --------------------------------------

// The shape from the pull request: lib/events.mjs exports EVENTS; another module sets
// CONVERSION_EVENT from it; the app imports that and passes it to trackEvent.
const EVENTS = (name) => `export const EVENTS = {\n  CHECKOUT_COMPLETED: '${name}',\n  PAGE_VIEW: 'page_view',\n};\n`;
const CHECKOUT = "import { EVENTS } from './lib/events.mjs';\nexport const CONVERSION_EVENT = EVENTS.CHECKOUT_COMPLETED;\n";
const viaEvents = (over = {}) => ({
  'src/lib/events.mjs': EVENTS('checkout_completed'),
  'src/checkout.mjs': CHECKOUT,
  'src/app.mjs': APP.replace("import { FLAG, EVENT } from './store.mjs';", "import { FLAG } from './store.mjs';\nimport { CONVERSION_EVENT } from './checkout.mjs';").replace('trackEvent(EVENT)', 'trackEvent(CONVERSION_EVENT)'),
  'service/api.mjs': null, // only the browser sends the event, so nothing else hides a miss
  ...over,
});

test('event-name: EVENTS.CHECKOUT_COMPLETED through an imported constant resolves (no warning)', () => {
  const r = run(viaEvents());
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.dynamicEvents, []);
  assert.deepEqual(r.sent.checkout_completed, ['src/app.mjs:16']);
});

test('event-name: a camelCase value in the constants object is named, with the line that sets it', () => {
  // the server still sends the right name, so the browser's camelCase one is a near miss
  let r = run(viaEvents({ 'src/lib/events.mjs': EVENTS('checkoutCompleted'), 'service/api.mjs': SERVICE }));
  assert.deepEqual(rules(r), ['error:event-near-miss']);
  assert.match(r.findings[0].message, /src\/app\.mjs:16 sends checkoutCompleted, a near miss of the metric event checkout_completed/);
  // nothing else sends it: the metric is never sent, and lint points at the constants file
  r = run(viaEvents({ 'src/lib/events.mjs': EVENTS('checkoutCompleted') }));
  assert.deepEqual(rules(r), ['error:metric-event-not-sent']);
  assert.match(r.findings[0].message, /sends checkoutCompleted instead \(the value set at src\/lib\/events\.mjs:2\)/);
  assert.deepEqual([r.findings[0].location.file, r.findings[0].location.line], ['src/lib/events.mjs', 2]);
});

test('event-name: the member access also resolves in the same file, frozen, nested or used directly', () => {
  const same = "import flagsmith from 'flagsmith';\nconst EV = Object.freeze({ done: { CHECKOUT: 'checkout_completed' } });\nconst NAME = EV.done.CHECKOUT;\nexport async function pay() {\n  flagsmith.trackEvent(NAME);\n  await flagsmith.flushEvents();\n}\n";
  let r = run({ 'src/app.mjs': APP.replace('trackEvent(EVENT)', 'trackEvent(other)'), 'src/pay.mjs': same, 'service/api.mjs': null });
  assert.deepEqual(r.findings, []);
  r = run(viaEvents({ 'src/checkout.mjs': null, 'src/app.mjs': viaEvents()['src/app.mjs'].replace("import { CONVERSION_EVENT } from './checkout.mjs';", "import { EVENTS } from './lib/events.mjs';").replace('trackEvent(CONVERSION_EVENT)', 'trackEvent(EVENTS.CHECKOUT_COMPLETED)') }));
  assert.deepEqual(r.findings, []);
});
