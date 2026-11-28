import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintSources, lint, scanSource, lintAnnotations, lintMarkdown, lintJson, lintReport } from '../src/lint.mjs';
import { parseUnifiedDiff } from '../src/diff.mjs';
import { setColour } from '../src/ui.mjs';

setColour(false);

// A small app shaped like the sample: constants module, browser app, a server SDK service.
const SPEC = {
  version: 1,
  feature: { name: 'paypal_button', control_value: 'card-only', variations: [{ key: 'show-paypal', value: 'show-paypal' }] },
  experiment: { name: 'PayPal', rollout: { enabled: true, rollout_percentage: 10, split: { 'show-paypal': 50 }, audience: { match: 'any', segments: ['Markets'] } } },
  metrics: [{ name: 'Checkout Completion', event: 'checkout_completed', aggregation: 'occurrence' }],
  segments: [{ name: 'Markets', rules: [{ type: 'ALL', conditions: [], rules: [{ type: 'ANY', rules: [], conditions: [{ property: 'country', operator: 'IN', value: 'GB,US' }] }] }] }],
};
const specText = (spec) => JSON.stringify(spec, null, 2);

const STORE = `export const FLAG = 'paypal_button';
export const EVENT = 'checkout_completed';
export function traits(user) {
  return { country: user.country };
}
`;

const APP = `import flagsmith from 'flagsmith';
import { FLAG, EVENT, traits } from './store.mjs';

async function signIn(user) {
  // identify first, so the exposure carries the identity
  await flagsmith.identify(user.id, traits(user));
}

async function openCheckout() {
  const flag = flagsmith.getExperimentFlag(FLAG);
  render(flag);
  await flagsmith.flushEvents();
}

async function pay(method) {
  const res = await fetch('/api/orders', { method: 'POST', body: JSON.stringify({ method }) });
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

function files(over = {}) {
  const base = { 'src/store.mjs': STORE, 'src/app.mjs': APP, 'service/api.mjs': SERVICE };
  return Object.entries({ ...base, ...over }).filter(([, t]) => t != null).map(([rel, text]) => ({ rel, text }));
}

function run({ spec = SPEC, over = {}, diff = '' } = {}) {
  return lintSources({ spec, specFile: { rel: '.headcount/experiment.json', text: specText(spec) }, files: files(over), diff: parseUnifiedDiff(diff) });
}

const rules = (r) => r.findings.map((f) => `${f.level}:${f.rule}:${f.cause}`);

test('the unchanged fixture app has no findings', () => {
  const r = run();
  assert.deepEqual(r.findings, []);
  assert.deepEqual(Object.keys(r.sent), ['checkout_completed']);
  assert.equal(r.sent.checkout_completed.length, 2);
});

test('the lexer blanks strings, comments and regexes but keeps positions and literals', () => {
  const text = "const a = 'x(y'; // trackEvent(\nconst re = /it's\\/ok/g; const t = `t${a}b`;\n";
  const { code, strings } = scanSource(text);
  assert.equal(code.length, text.length);
  assert.ok(!code.includes('trackEvent'));
  assert.ok(!code.includes("it's"));
  assert.deepEqual(strings.map((s) => s.value), ['x(y']);
});

test('event-name: a renamed constant is named as the near miss, with the constant line', () => {
  const r = run({ over: { 'src/store.mjs': STORE.replace("'checkout_completed'", "'checkoutCompleted'") } });
  assert.deepEqual(rules(r), ['error:metric-event-not-sent:event-name']);
  const f = r.findings[0];
  assert.match(f.message, /sends checkoutCompleted instead/);
  assert.match(f.message, /case or separators/);
  assert.deepEqual([f.location.file, f.location.line], ['src/store.mjs', 2]);
});

test('event-name: a near miss on one branch is an error even though the metric event is sent', () => {
  const r = run({ over: { 'src/app.mjs': APP.replace('flagsmith.trackEvent(EVENT);', "flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : EVENT);") } });
  assert.deepEqual(rules(r), ['error:event-near-miss:event-name']);
  assert.match(r.findings[0].message, /one branch only \(when method === 'paypal'\)/);
});

test('event-name: unrelated events are listed, not flagged; computed names give a warning', () => {
  let r = run({ over: { 'src/extra.mjs': "import flagsmith from 'flagsmith';\nexport const view = () => { flagsmith.trackEvent('page_view'); flagsmith.flushEvents(); };\n" } });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.unmatchedEvents, ['page_view']);
  r = run({
    over: {
      'src/app.mjs': APP.replace('flagsmith.trackEvent(EVENT);', 'flagsmith.trackEvent(eventName());'),
      'service/api.mjs': SERVICE.replace('trackEvent(EVENT,', 'trackEvent(computed,'),
    },
  });
  assert.deepEqual(rules(r), ['warning:metric-event-not-sent:event-name']);
  assert.equal(r.dynamicEvents.length, 2);
});

test('event-name: an event sent nowhere at all is an error', () => {
  const spec = { ...SPEC, metrics: [...SPEC.metrics, { name: 'Refunds', event: 'refund_issued', aggregation: 'count' }] };
  const r = run({ spec });
  assert.deepEqual(rules(r), ['error:metric-event-not-sent:event-name']);
  assert.match(r.findings[0].message, /refund_issued, and no code sends it/);
});

test('identity: identify() after the flag read in the same function', () => {
  const app = APP.replace('  await flagsmith.identify(user.id, traits(user));\n', '').replace(
    '  render(flag);\n',
    '  render(flag);\n  await flagsmith.identify(state.user.id, traits(state.user));\n',
  );
  const r = run({ over: { 'src/app.mjs': app } });
  assert.deepEqual(rules(r), ['error:identify-after-read:identified-late']);
  assert.match(r.findings[0].message, /In openCheckout\(\), identify\(\) on line 11 runs after the experiment flag paypal_button is read on line 9/);
});

test('identity: an app that never identifies', () => {
  const r = run({ over: { 'src/app.mjs': APP.replace('  await flagsmith.identify(user.id, traits(user));\n', '') } });
  assert.deepEqual(rules(r), ['error:never-identified:unidentified']);
});

test('identity: logout() before the conversion event in the same function', () => {
  const r = run({ over: { 'src/app.mjs': APP.replace('  flagsmith.trackEvent(EVENT);', '  await flagsmith.logout();\n  flagsmith.trackEvent(EVENT);') } });
  assert.deepEqual(rules(r), ['error:reset-before-event:unidentified']);
  assert.match(r.findings[0].message, /flagsmith\.logout\(\) on line 17 runs before trackEvent\(EVENT\) on line 18 in pay\(\)/);
});

test('identity: logout() after the event, or form.reset(), is fine', () => {
  let r = run({ over: { 'src/app.mjs': APP.replace('  await flagsmith.flushEvents();\n}\n$', '').replace(/flagsmith\.trackEvent\(EVENT\);\n  await flagsmith\.flushEvents\(\);/, 'flagsmith.trackEvent(EVENT);\n  await flagsmith.flushEvents();\n  await flagsmith.logout();') } });
  assert.deepEqual(r.findings, []);
  r = run({ over: { 'src/app.mjs': APP.replace('  flagsmith.trackEvent(EVENT);', '  form.reset();\n  flagsmith.trackEvent(EVENT);') } });
  assert.deepEqual(r.findings, []);
});

test('identity: a conditional identify() is a warning', () => {
  const r = run({ over: { 'src/app.mjs': APP.replace('  await flagsmith.identify(', "  if (user.country !== 'DE') await flagsmith.identify(") } });
  assert.deepEqual(rules(r), ['warning:conditional-identify:unidentified']);
  const block = run({ over: { 'src/app.mjs': APP.replace('  await flagsmith.identify(user.id, traits(user));', '  if (consented) {\n    await flagsmith.identify(user.id, traits(user));\n  }') } });
  assert.deepEqual(rules(block), ['warning:conditional-identify:unidentified']);
});

test('identity: a server read without an identity', () => {
  const r = run({ over: { 'service/api.mjs': SERVICE.replace('getExperimentFlag(FLAG, user, { country })', 'getExperimentFlag(FLAG)') } });
  assert.ok(rules(r).includes('error:never-identified:unidentified'));
});

test('flush: no flushEvents anywhere is an error per function; one missing is a warning', () => {
  let r = run({ over: { 'src/app.mjs': APP.replaceAll('  await flagsmith.flushEvents();\n', '') } });
  assert.deepEqual(rules(r), ['error:no-flush:not-flushed', 'error:no-flush:not-flushed']);
  r = run({ over: { 'src/app.mjs': APP.replace('  flagsmith.trackEvent(EVENT);\n  await flagsmith.flushEvents();\n', '  flagsmith.trackEvent(EVENT);\n') } });
  assert.deepEqual(rules(r), ['warning:no-flush:not-flushed']);
  assert.match(r.findings[0].message, /In pay\(\), trackEvent\(EVENT\)/);
});

test('flush: a pagehide listener that flushes satisfies the rule; the server SDK needs close()', () => {
  const app = APP.replaceAll('  await flagsmith.flushEvents();\n', '') + "addEventListener('pagehide', () => flagsmith.flushEvents());\n";
  assert.deepEqual(run({ over: { 'src/app.mjs': app } }).findings, []);
  const r = run({ over: { 'service/api.mjs': SERVICE.replace("process.on('SIGTERM', () => flagsmith.close(5000));\n", '') } });
  assert.deepEqual(rules(r), ['error:no-flush:not-flushed']);
  assert.match(r.findings[0].message, /never calls close\(\)/);
});

test('flush: the diff line that removed the flush is reported for each function', () => {
  const app = APP.replaceAll('  await flagsmith.flushEvents();\n', '');
  const diff = `--- a/src/app.mjs\n+++ b/src/app.mjs\n@@ -10,4 +10,3 @@\n   const flag = flagsmith.getExperimentFlag(FLAG);\n   render(flag);\n-  await flagsmith.flushEvents();\n }\n@@ -17,3 +16,2 @@\n   flagsmith.trackEvent(EVENT);\n-  await flagsmith.flushEvents();\n }\n`;
  const r = run({ over: { 'src/app.mjs': app }, diff });
  assert.deepEqual(r.findings.map((f) => [f.change.kind, f.change.line]).sort(), [['del', 12], ['del', 17]]);
});

test('timestamp: seconds on a server-side events post; milliseconds are fine', () => {
  const post = (ts) => `export async function record(id) {\n  await fetch(BASE + '/api/v1/events', { method: 'POST', body: JSON.stringify({ events: [{ event: 'checkout_completed', identifier: id, timestamp: ${ts} }] }) });\n}\n`;
  let r = run({ over: { 'service/post.mjs': post('Math.floor(Date.now() / 1000)') } });
  assert.deepEqual(rules(r), ['error:timestamp-seconds:timestamp']);
  assert.match(r.findings[0].message, /seconds since the epoch; Flagsmith expects milliseconds/);
  r = run({ over: { 'service/post.mjs': post('Date.now()') } });
  assert.deepEqual(r.findings, []);
  // a variable assigned seconds in the same function
  r = run({ over: { 'service/post.mjs': post('ts').replace('{\n  await', '{\n  const ts = Math.round(new Date().getTime() / 1000);\n  await') } });
  assert.deepEqual(rules(r), ['error:timestamp-seconds:timestamp']);
});

test('timestamp: a post that sends the metric event counts as sending it', () => {
  const post = "export async function record(id) {\n  await fetch('/api/v1/events', { method: 'POST', body: JSON.stringify({ events: [{ event: EVENT, identifier: id, timestamp: Date.now() }] }) });\n}\nimport { EVENT } from '../src/store.mjs';\n";
  const r = run({ over: { 'src/app.mjs': APP.replace('  flagsmith.trackEvent(EVENT);\n', ''), 'service/api.mjs': SERVICE.replace('  flagsmith.trackEvent(EVENT, { identifier: user });\n', ''), 'service/post.mjs': post } });
  assert.deepEqual(r.findings, []);
  assert.ok(r.sent.checkout_completed.some((s) => s.startsWith('service/post.mjs')));
});

test('payload: a canvas data URL on the event, with a size estimate over 2 MiB', () => {
  const app = APP.replace('flagsmith.trackEvent(EVENT);', 'flagsmith.trackEvent(EVENT, { value: snapshot() });') +
    "function snapshot() {\n  const canvas = document.createElement('canvas');\n  canvas.width = 900;\n  canvas.height = 900;\n  return canvas.toDataURL('image/png');\n}\n";
  const r = run({ over: { 'src/app.mjs': app } });
  assert.deepEqual(rules(r), ['error:large-payload:batch-size']);
  assert.match(r.findings[0].message, /900 x 900 canvas: up to about 4\.12 MiB/);
  // base64 of unknown size: a warning
  const w = run({ over: { 'src/app.mjs': APP.replace('flagsmith.trackEvent(EVENT);', 'flagsmith.trackEvent(EVENT, { blob: btoa(raw) });') } });
  assert.deepEqual(rules(w), ['warning:large-payload:batch-size']);
  // small metadata is fine
  assert.deepEqual(run({ over: { 'src/app.mjs': APP.replace('flagsmith.trackEvent(EVENT);', 'flagsmith.trackEvent(EVENT, { value: 12 });') } }).findings, []);
});

test('export: a variation without a key, and a split naming no variation', () => {
  const spec = structuredClone(SPEC);
  spec.feature.variations[0].key = null;
  spec.experiment.rollout.split = { 'value:show-paypal': 50 };
  const r = run({ spec });
  assert.deepEqual(rules(r), ['error:unkeyed-variation:unkeyed-variation', 'error:split-unknown-key:unkeyed-variation']);
  assert.equal(r.findings[0].location.file, '.headcount/experiment.json');
  assert.match(r.findings[0].location.text, /"key": null/);
});

test('traits: the audience reads a trait the identify path does not set', () => {
  const r = run({ over: { 'src/store.mjs': STORE.replace('{ country: user.country }', '{ shipping_country: user.country }') } });
  assert.deepEqual(rules(r), ['error:trait-not-set:outside-rollout']);
  assert.match(r.findings[0].message, /reads trait country; identify\(\) on src\/app\.mjs:6 sets shipping_country/);
  assert.deepEqual([r.findings[0].location.file, r.findings[0].location.line], ['src/store.mjs', 4]);
});

test('traits: setTrait elsewhere, spreads and computed traits do not raise false positives', () => {
  let r = run({ over: { 'src/store.mjs': STORE.replace('{ country: user.country }', '{ ...base(user) }') + 'function base(u) {\n  return { country: u.country };\n}\n' } });
  assert.deepEqual(r.findings, []);
  r = run({ over: { 'src/store.mjs': STORE.replace('{ country: user.country }', 'Object.fromEntries(pairs(user))') } });
  assert.deepEqual(r.findings, []);
  r = run({ over: { 'src/store.mjs': STORE.replace('{ country: user.country }', '{}'), 'src/more.mjs': "import flagsmith from 'flagsmith';\nexport const set = (c) => flagsmith.setTrait('country', c);\n" } });
  assert.deepEqual(r.findings, []);
});

test('the flag never being read is a warning', () => {
  const r = run({
    over: {
      'src/app.mjs': APP.replace('flagsmith.getExperimentFlag(FLAG)', "flagsmith.getExperimentFlag('other_flag')"),
      'service/api.mjs': SERVICE.replace('getExperimentFlag(FLAG, user', "getExperimentFlag('other_flag', user"),
    },
  });
  assert.ok(rules(r).includes('warning:flag-never-read:null'));
});

test('annotations, markdown, JSON and the terminal report', () => {
  const r = { ...run({ over: { 'src/store.mjs': STORE.replace("'checkout_completed'", "'checkoutCompleted'") } }), cwd: '/repo', ms: 12.3, errors: 1, warnings: 0, experiment: '.headcount/experiment.json' };
  const [a] = lintAnnotations(r, { workspace: '/repo' });
  assert.match(a, /^::error file=src\/store\.mjs,line=2,title=Headcount lint%3A A metric event is never sent::Metric/);
  const md = lintMarkdown(r);
  assert.match(md, /Headcount lint: 1 error, 0 warnings/);
  assert.match(md, /the full check is the verdict/);
  assert.equal(lintJson(r).ok, false);
  assert.match(lintReport(r), /Likely cause \(Flagsmith troubleshooting list\): The event name does not match the metric exactly/);
});

test('no timestamps or dates leak into the output', () => {
  const r = { ...run(), cwd: '/repo', ms: 1, errors: 0, warnings: 0, experiment: 'x' };
  assert.doesNotMatch(JSON.stringify(lintJson(r)) + lintMarkdown(r), /\d{4}-\d{2}-\d{2}/);
});

// ---- on disk, through the CLI ----

const bin = fileURLToPath(new URL('../bin/headcount.mjs', import.meta.url));
const cli = (args) => spawnSync(process.execPath, [bin, 'lint', '--no-color', ...args], { encoding: 'utf8' });

function scratch(over = {}, spec = SPEC) {
  const dir = mkdtempSync(join(tmpdir(), 'headcount-lint-'));
  mkdirSync(join(dir, '.headcount'), { recursive: true });
  writeFileSync(join(dir, '.headcount', 'experiment.json'), specText(spec));
  for (const { rel, text } of files(over)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  // skipped by default: tests, node_modules
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'x.mjs'), "flagsmith.trackEvent('checkoutCompleted');\n");
  mkdirSync(join(dir, 'node_modules', 'sdk'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'sdk', 'index.js'), "flagsmith.trackEvent('checkoutCompleted');\n");
  return dir;
}

test('CLI exit codes: 0 clean, 1 errors, 2 could not run', () => {
  const clean = scratch();
  const bad = scratch({ 'src/store.mjs': STORE.replace("'checkout_completed'", "'checkoutCompleted'") });
  const empty = mkdtempSync(join(tmpdir(), 'headcount-lint-'));
  try {
    let p = cli(['--cwd', clean]);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /0 errors, 0 warnings/);
    p = cli(['--cwd', bad, '--json']);
    assert.equal(p.status, 1);
    assert.equal(JSON.parse(p.stdout).findings[0].rule, 'metric-event-not-sent');
    p = cli(['--cwd', bad, '--annotate', '--exclude', 'tests']);
    assert.match(p.stdout, /^::error file=/m);
    p = cli(['--cwd', empty]);
    assert.equal(p.status, 2);
    assert.match(p.stderr, /No experiment file/);
  } finally {
    for (const d of [clean, bad, empty]) rmSync(d, { recursive: true, force: true });
  }
});

test('CLI: --summary appends markdown, --src limits the files read', () => {
  const dir = scratch();
  try {
    const summary = join(dir, 'summary.md');
    const p = cli(['--cwd', dir, '--summary', summary, '--src', 'src', '--json']);
    assert.equal(p.status, 0, p.stderr);
    assert.equal(JSON.parse(p.stdout).files, 2);
    assert.ok(existsSync(summary));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The real sample app, when this checkout has it next to the action (the monorepo layout).
const sample = fileURLToPath(new URL('../../sample-app/', import.meta.url));
test('the unchanged sample app lints clean', { skip: !existsSync(join(sample, '.headcount', 'experiment.json')) }, () => {
  const r = lint({ cwd: sample });
  assert.deepEqual(r.findings.map((f) => f.message), []);
  assert.ok(r.sent.checkout_completed.length >= 2);
});
