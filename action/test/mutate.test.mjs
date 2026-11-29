import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  findMutants,
  nearMissName,
  renamedTraitKey,
  lineDiff,
  unifiedPatch,
  applyEdits,
  verifyMutant,
  plantMutant,
  mutateMarkdown,
  headline,
  score,
  OPERATORS,
} from '../src/mutate.mjs';
import { parseUnifiedDiff } from '../src/diff.mjs';
import { setColour } from '../src/ui.mjs';

setColour(false);

const SPEC = {
  version: 1,
  feature: { name: 'paypal_button', control_value: 'card-only', variations: [{ key: 'show-paypal', value: 'show-paypal' }] },
  experiment: { name: 'PayPal', rollout: { enabled: true, rollout_percentage: 10, split: { 'show-paypal': 50 }, audience: { match: 'any', segments: ['Markets'] } } },
  metrics: [{ name: 'Checkout Completion', event: 'checkout_completed', aggregation: 'occurrence' }],
  segments: [{ name: 'Markets', rules: [{ type: 'ALL', conditions: [], rules: [{ type: 'ANY', rules: [], conditions: [{ property: 'country', operator: 'IN', value: 'GB,US' }] }] }] }],
};

// A small app shaped like the sample: constants module, browser app, a server SDK service.
const STORE = `export const FLAG = 'paypal_button';
export const EVENT = 'checkout_completed';
export function traits(user) {
  return { country: user.country };
}
`;
const APP = `import flagsmith from 'flagsmith';
import { FLAG, EVENT, traits } from './store.mjs';
const state = { user: null };

async function signIn(id, country) {
  state.user = { id, country };
  await flagsmith.identify(state.user.id, traits(state.user));
}

async function openCheckout() {
  const flag = flagsmith.getExperimentFlag(FLAG);
  render(flag);
  await flagsmith.flushEvents();
}

async function pay() {
  flagsmith.trackEvent(EVENT);
  await flagsmith.flushEvents();
}
`;
const SERVER = `import { Flagsmith } from '@flagsmith/nodejs';
import { FLAG, EVENT } from './store.mjs';
const flagsmith = new Flagsmith({});
export async function options(user, country) {
  const flag = await flagsmith.getExperimentFlag(FLAG, user, { country });
  return flag;
}
export function order(user) {
  flagsmith.trackEvent(EVENT, { identifier: user });
}
export async function stop() {
  await flagsmith.close(5000);
}
`;
const FILES = [
  { rel: 'src/store.mjs', text: STORE },
  { rel: 'src/app.mjs', text: APP },
  { rel: 'server/api.mjs', text: SERVER },
];

const byId = (r, id) => r.mutants.find((m) => m.id === id);
const sites = (r, op) => r.mutants.filter((m) => m.operator === op).map((m) => `${m.file}:${m.line}`);

test('near-miss names and renamed trait keys', () => {
  assert.equal(nearMissName('checkout_completed'), 'checkoutCompleted');
  assert.equal(nearMissName('checkoutCompleted'), 'checkout_completed');
  assert.equal(nearMissName('checkout.completed'), 'checkoutCompleted');
  assert.equal(nearMissName('purchase'), 'Purchase');
  assert.equal(renamedTraitKey('country'), 'country_code');
  assert.equal(renamedTraitKey('ship_country'), 'shipCountry');
  assert.equal(renamedTraitKey('shipCountry'), 'ship_country');
});

test('finds one mutant per call site for every operator on a sample-shaped app', () => {
  const r = findMutants({ spec: SPEC, files: FILES });
  assert.deepEqual(sites(r, 'event-rename'), ['src/app.mjs:17', 'server/api.mjs:9']);
  assert.deepEqual(sites(r, 'identify-late'), ['src/app.mjs:7']);
  assert.deepEqual(sites(r, 'drop-flush'), ['src/app.mjs:13', 'src/app.mjs:18', 'server/api.mjs:12']);
  assert.deepEqual(sites(r, 'trait-key'), ['src/store.mjs:4', 'server/api.mjs:5']);
  assert.deepEqual(sites(r, 'trait-value-case'), ['src/store.mjs:4', 'server/api.mjs:5']);
  assert.deepEqual(sites(r, 'timestamp-seconds'), []);
  assert.ok(r.notes.some((n) => n.startsWith('timestamp-seconds')));
  // The server reads with the identity in the call: nothing to move, said so.
  assert.ok(r.skipped.some((s) => s.operator === 'identify-late' && s.file === 'server/api.mjs' && /passes the identity/.test(s.reason)));
  for (const m of r.mutants) assert.equal(m.cause, OPERATORS[m.operator].cause);
});

test('event-rename changes only the call, not the shared constant', () => {
  const r = findMutants({ spec: SPEC, files: FILES, only: ['event-rename'] });
  const m = byId(r, 'event-rename-1');
  assert.equal(m.file, 'src/app.mjs');
  assert.match(m.after, /flagsmith\.trackEvent\('checkoutCompleted'\);/);
  assert.match(m.description, /set at src\/store\.mjs:2; only this call changes/);
  const ops = lineDiff(m.before, m.after).filter((x) => x.op !== ' ');
  assert.deepEqual(ops.map((x) => [x.op, x.text.trim()]), [
    ['-', 'flagsmith.trackEvent(EVENT);'],
    ['+', "flagsmith.trackEvent('checkoutCompleted');"],
  ]);
  // The server call keeps its second argument.
  assert.match(byId(r, 'event-rename-2').after, /trackEvent\('checkoutCompleted', \{ identifier: user \}\)/);
});

test('event-rename keeps a literal quote style and skips computed names', () => {
  const files = [
    { rel: 'a.mjs', text: `flagsmith.identify('u');\nflagsmith.trackEvent("checkout_completed");\nflagsmith.trackEvent(paid ? 'checkout_completed' : 'other');\nflagsmith.trackEvent(name);\n` },
  ];
  const r = findMutants({ spec: SPEC, files, only: ['event-rename'] });
  assert.equal(r.mutants.length, 1);
  assert.match(r.mutants[0].after, /trackEvent\("checkoutCompleted"\)/);
  assert.ok(r.skipped.some((s) => s.line === 3 && /one of checkout_completed, other/.test(s.reason)));
  // A name lint cannot read is not a metric event site at all.
  assert.ok(!r.skipped.some((s) => s.line === 4));
});

test('event-rename reaches server-side posts to the events endpoint', () => {
  const files = [{ rel: 'post.mjs', text: `await fetch(url + '/events/', { body: JSON.stringify({ event: 'checkout_completed', identity_identifier: id }) });\n` }];
  const r = findMutants({ spec: SPEC, files, only: ['event-rename'] });
  assert.equal(r.mutants.length, 1);
  assert.match(r.mutants[0].after, /event: 'checkoutCompleted'/);
});

test('identify-late moves the call across functions in one file, with the edit verified', () => {
  const r = findMutants({ spec: SPEC, files: FILES, only: ['identify-late'] });
  const m = byId(r, 'identify-late-1');
  assert.match(m.description, /from signIn\(\) line 7 to just after the flag read on line 11 in openCheckout\(\)/);
  const lines = m.after.split('\n');
  assert.equal(lines[5], '  state.user = { id, country };');
  assert.equal(lines[6], '}');
  assert.equal(lines[9], '  const flag = flagsmith.getExperimentFlag(FLAG);');
  assert.equal(lines[10], '  await flagsmith.identify(state.user.id, traits(state.user));');
  assert.equal(m.after.length, m.before.length);
});

test('identify-late moves within one function and skips unsafe moves with a reason', () => {
  const same = `async function go(id) {\n  await flagsmith.identify(id);\n  const flag = flagsmith.getExperimentFlag('paypal_button');\n  use(flag);\n}\n`;
  const r1 = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text: same }], only: ['identify-late'] });
  assert.equal(r1.mutants.length, 1);
  assert.deepEqual(r1.mutants[0].after.split('\n').slice(1, 3), ["  const flag = flagsmith.getExperimentFlag('paypal_button');", '  await flagsmith.identify(id);']);

  const local = `async function signIn(id) {\n  await flagsmith.identify(id);\n}\nasync function open() {\n  const flag = flagsmith.getExperimentFlag('paypal_button');\n}\n`;
  const r2 = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text: local }], only: ['identify-late'] });
  assert.equal(r2.mutants.length, 0);
  assert.match(r2.skipped[0].reason, /uses id, local to signIn\(\)/);

  const sync = `const s = {};\nasync function signIn() {\n  await flagsmith.identify(s.id);\n}\nfunction open() {\n  const flag = flagsmith.getExperimentFlag('paypal_button');\n}\n`;
  const r3 = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text: sync }], only: ['identify-late'] });
  assert.match(r3.skipped[0].reason, /awaited and open\(\) is not async/);

  const expr = `async function go(id) {\n  const ok = await flagsmith.identify(id) && true;\n  const flag = flagsmith.getExperimentFlag('paypal_button');\n}\n`;
  const r4 = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text: expr }], only: ['identify-late'] });
  assert.match(r4.skipped[0].reason, /part of a larger expression/);

  const other = `export async function signIn(s) {\n  await flagsmith.identify(s.id);\n}\n`;
  const reader = `export function open() {\n  return flagsmith.getExperimentFlag('paypal_button');\n}\n`;
  const r5 = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text: other }, { rel: 'b.mjs', text: reader }], only: ['identify-late'] });
  assert.match(r5.skipped[0].reason, /read in another file \(b\.mjs:2\)/);
});

test('drop-flush removes a standalone flush line and skips flushes inside expressions', () => {
  const text = [
    'flagsmith.identify("u");',
    'async function a() {',
    '  await flagsmith.flushEvents();',
    '}',
    'function b(x) {',
    '  if (x) flagsmith.flushEvents();',
    '  done.then(() => flagsmith.flushEvents());',
    '  server.close();',
    '}',
    '',
  ].join('\n');
  const r = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text }], only: ['drop-flush'] });
  assert.deepEqual(r.mutants.map((m) => m.line), [3]);
  assert.equal(r.mutants[0].after, text.replace('  await flagsmith.flushEvents();\n', ''));
  const reasons = r.skipped.map((s) => `${s.line}: ${s.reason}`);
  assert.ok(reasons.some((x) => x.startsWith('6:') && /unbraced body/.test(x)), reasons.join('\n'));
  assert.ok(reasons.some((x) => x.startsWith('7:') && /larger expression/.test(x)), reasons.join('\n'));
  // server.close() is not the SDK.
  assert.ok(!r.skipped.some((s) => s.line === 8) && !r.mutants.some((m) => m.line === 8));
});

test('trait-key renames plain, quoted and shorthand keys and setTrait literals', () => {
  const text = `flagsmith.identify('u', { 'country': c });\nflagsmith.identify('v', { country });\nflagsmith.setTrait('country', c);\n`;
  const r = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text }], only: ['trait-key'] });
  const after = r.mutants.map((m) => m.after.split('\n')[m.line - 1]);
  assert.deepEqual(after, ["flagsmith.identify('u', { 'country_code': c });", "flagsmith.identify('v', { country_code: country });", "flagsmith.setTrait('country_code', c);"]);
  // Through a helper function's returned object, the edit lands in the helper's file.
  const r2 = findMutants({ spec: SPEC, files: FILES, only: ['trait-key'] });
  assert.equal(byId(r2, 'trait-key-1').file, 'src/store.mjs');
  assert.match(byId(r2, 'trait-key-1').after, /return \{ country_code: user\.country \};/);
  assert.match(byId(r2, 'trait-key-2').after, /\{ country_code: country \}/);
});

test('trait-value-case flips literals, guards computed values and skips calls', () => {
  const text = `flagsmith.identify('u', { country: 'GB' });\nflagsmith.identify('v', { country: user.country });\nflagsmith.identify('w', { country: pick() });\n`;
  const r = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text }], only: ['trait-value-case'] });
  const after = r.mutants.map((m) => m.after.split('\n')[m.line - 1]);
  assert.deepEqual(after, [
    "flagsmith.identify('u', { country: 'gb' });",
    "flagsmith.identify('v', { country: (typeof user.country === 'string' ? user.country.toLowerCase() : user.country) });",
  ]);
  assert.match(r.skipped.find((s) => s.line === 3).reason, /computed \(pick\(\)\); changing its case would evaluate it twice/);
  // Mixed-case segment values: no direction to flip.
  const mixed = structuredClone(SPEC);
  mixed.segments[0].rules[0].rules[0].conditions[0].value = 'GB,us';
  const r2 = findMutants({ spec: mixed, files: [{ rel: 'a.mjs', text }], only: ['trait-value-case'] });
  assert.equal(r2.mutants.length, 0);
  assert.match(r2.skipped[0].reason, /mix upper and lower case/);
});

test('timestamp-seconds divides a millisecond clock read on an event post', () => {
  const text = `await fetch(api + '/events/', { body: JSON.stringify({ event: 'checkout_completed', timestamp: Date.now() }) });\nawait fetch(api + '/events/', { body: JSON.stringify({ event: 'x', timestamp: ts }) });\n`;
  const r = findMutants({ spec: SPEC, files: [{ rel: 'a.mjs', text }], only: ['timestamp-seconds'] });
  assert.equal(r.mutants.length, 1);
  assert.match(r.mutants[0].after, /timestamp: Math\.floor\(\(Date\.now\(\)\) \/ 1000\)/);
  assert.match(r.skipped[0].reason, /not a millisecond clock read/);
});

test('--only keeps the named operators', () => {
  const r = findMutants({ spec: SPEC, files: FILES, only: ['drop-flush'] });
  assert.ok(r.mutants.length && r.mutants.every((m) => m.operator === 'drop-flush'));
  assert.deepEqual(r.mutants.map((m) => m.id), ['drop-flush-1', 'drop-flush-2', 'drop-flush-3']);
});

test('verifyMutant refuses edits that touch other lines or add stray lines', () => {
  const before = 'a\nb\nc\n';
  assert.equal(verifyMutant(before, 'a\nB\nc\n', { lines: [2], added: ['B'] }).ok, true);
  assert.match(verifyMutant(before, 'A\nB\nc\n', { lines: [2], added: ['B'] }).reason, /also changed line 1/);
  assert.match(verifyMutant(before, 'a\nB\nx\nc\n', { lines: [2], added: ['B'] }).reason, /unexpected line "x"/);
  assert.match(verifyMutant(before, before, { lines: [2], added: [] }).reason, /changed nothing/);
  assert.match(verifyMutant('f(a);\n', 'f(a;\n', { lines: [1], added: ['f(a;'] }).reason, /unbalanced/);
});

test('the patch is a unified diff the cause finder reads at the right line', () => {
  const before = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
  const after = applyEdits(before, [[8, 13, 'THREE']]);
  const patch = unifiedPatch('x/f.mjs', before, after);
  assert.match(patch, /^diff --git a\/x\/f\.mjs b\/x\/f\.mjs\n--- a\/x\/f\.mjs\n\+\+\+ b\/x\/f\.mjs\n@@ -1,6 \+1,6 @@\n/);
  const parsed = parseUnifiedDiff(patch);
  assert.deepEqual(parsed.map((d) => [d.kind, d.line, d.text]), [['del', 3, 'three'], ['add', 3, 'THREE']]);
  // Every generated mutant patch parses and names its own file.
  for (const m of findMutants({ spec: SPEC, files: FILES }).mutants) {
    const d = parseUnifiedDiff(m.patch);
    assert.ok(d.length && d.every((x) => x.file === m.file), m.id);
  }
});

test('plantMutant writes the mutant into a copy, proves it landed and checks it parses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-mutate-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'server'), { recursive: true });
    for (const f of FILES) writeFileSync(join(dir, f.rel), f.text);
    const [m] = findMutants({ spec: SPEC, files: FILES, only: ['identify-late'] }).mutants;
    plantMutant(dir, m);
    assert.equal(readFileSync(join(dir, m.file), 'utf8'), m.after);
    // A copy that drifted from the source the mutant came from is refused.
    assert.throws(() => plantMutant(dir, m), /differs from the source/);
    // A mutant that does not parse is refused.
    writeFileSync(join(dir, m.file), m.before);
    assert.throws(() => plantMutant(dir, { ...m, after: m.before.replace('async function pay() {', 'async function pay() {{') }), /does not parse/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the summary leads with the score and lists survivors first', () => {
  const report = {
    experiment: 'PayPal',
    feature: 'paypal_button',
    driver: 'tests',
    testCommand: 'npx playwright test',
    mutants: [
      { id: 'event-rename-1', operator: 'event-rename', cause: 'event-name', file: 'a.mjs', line: 3, description: 'trackEvent sends x instead of y', status: 'killed', causeNamed: true, causes: ['event-name'], ms: 1000 },
      { id: 'drop-flush-1', operator: 'drop-flush', cause: 'not-flushed', file: 'b.mjs', line: 9, description: 'flagsmith.close() removed', status: 'survived', ms: 2000 },
      { id: 'trait-key-1', operator: 'trait-key', cause: 'outside-rollout', file: 'c.mjs', line: 4, description: 'trait renamed', status: 'error', error: 'boom', ms: 10 },
    ],
    skipped: [{ operator: 'identify-late', file: 'd.mjs', line: 1, reason: 'not mechanical' }],
    notes: [],
    timing: {},
  };
  assert.deepEqual(score(report), { killed: 1, survived: 1, errors: 1, measured: 2, named: 1 });
  assert.equal(headline(report), 'Your tests catch 1 of 2 ways this experiment can silently break.');
  const md = mutateMarkdown(report);
  assert.match(md, /^## Headcount mutate: Your tests catch 1 of 2 ways this experiment can silently break\./);
  assert.match(md, /1 could not run and are not counted/);
  assert.ok(md.indexOf('Survivors') < md.indexOf('| Mutant |'));
  assert.match(md, /\*\*`b\.mjs:9`\*\* \(drop-flush\)/);
  const table = md.slice(md.indexOf('| Mutant |'));
  assert.ok(table.indexOf('drop-flush-1') < table.indexOf('trait-key-1') && table.indexOf('trait-key-1') < table.indexOf('event-rename-1'));
  assert.match(md, /identify-late at `d\.mjs:1`: not mechanical/);
});

const bin = fileURLToPath(new URL('../bin/headcount.mjs', import.meta.url));

test('headcount mutate --help, and --list writes the mutants without Docker', () => {
  const help = spawnSync(process.execPath, [bin, 'mutate', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--only <op,op>/);
  const dir = mkdtempSync(join(tmpdir(), 'hc-mutate-cli-'));
  try {
    mkdirSync(join(dir, '.headcount'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'server'), { recursive: true });
    writeFileSync(join(dir, '.headcount', 'experiment.json'), JSON.stringify(SPEC, null, 2));
    for (const f of FILES) writeFileSync(join(dir, f.rel), f.text);
    const out = join(dir, 'out');
    const r = spawnSync(process.execPath, [bin, 'mutate', '--cwd', dir, '--list', '--out-dir', out, '--no-color'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /10 mutants found; not run/);
    const json = JSON.parse(readFileSync(join(out, 'mutate.json'), 'utf8'));
    assert.equal(json.mutants.length, 10);
    assert.ok(existsSync(join(out, 'drop-flush-3', 'mutant.patch')));
    assert.ok(!('before' in json.mutants[0]) && !('after' in json.mutants[0]));
    const picked = spawnSync(process.execPath, [bin, 'mutate', '--cwd', dir, '--list', '--ids', 'drop-flush-2,event-rename-1', '--out-dir', join(dir, 'out2'), '--no-color'], { encoding: 'utf8' });
    assert.equal(picked.status, 0, picked.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'out2', 'mutate.json'), 'utf8')).mutants.map((m) => m.id), ['event-rename-1', 'drop-flush-2']);
    const noId = spawnSync(process.execPath, [bin, 'mutate', '--cwd', dir, '--list', '--ids', 'drop-flush-9'], { encoding: 'utf8' });
    assert.equal(noId.status, 2);
    assert.match(noId.stderr, /No mutant drop-flush-9/);
    const bad = spawnSync(process.execPath, [bin, 'mutate', '--cwd', dir, '--only', 'nope', '--list'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Unknown mutation operator "nope"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
