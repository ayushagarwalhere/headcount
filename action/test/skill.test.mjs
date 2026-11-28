// The agent skill skills/headcount-check: Agent Skills format (agentskills.io/specification), every
// headcount command, flag and environment variable it names exists in this CLI, every finding and
// cause id has a fix, and the helper script behaves (lint for real, run without Docker, result
// on recorded and synthetic runs). Nothing here starts Docker.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RULES } from '../src/lint.mjs';
import { CAUSES } from '../src/causes.mjs';

const action = fileURLToPath(new URL('../', import.meta.url));
const candidates = [join(action, 'skills', 'headcount-check'), join(action, '..', 'skills', 'headcount-check')];
const SKILL = candidates.find((d) => existsSync(join(d, 'SKILL.md')));
const skip = SKILL ? false : 'skill folder not present';
const BIN = join(action, 'bin', 'headcount.mjs');
const read = (p) => readFileSync(p, 'utf8');

function skillTexts() {
  const files = [join(SKILL, 'SKILL.md'), ...readdirSync(join(SKILL, 'references')).map((f) => join(SKILL, 'references', f))];
  return files.map((f) => ({ file: f, text: read(f) }));
}

/** The skill's frontmatter: flat `key: value` lines plus one level of nested map (metadata). */
function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(m, 'SKILL.md starts with a --- frontmatter block');
  const meta = {};
  let parent = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const nested = /^\s+([\w-]+):\s*(.*)$/.exec(line);
    const top = /^([\w-]+):\s*(.*)$/.exec(line);
    const unq = (v) => v.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    if (nested && parent) meta[parent][nested[1]] = unq(nested[2]);
    else if (top) {
      if (top[2] === '') {
        parent = top[1];
        meta[parent] = {};
      } else {
        parent = null;
        meta[top[1]] = unq(top[2]);
      }
    } else assert.fail(`frontmatter line not parsed: ${line}`);
  }
  return { meta, body: text.slice(m[0].length) };
}

/** Option names of a parseArgs({ options: { ... } }) call, read from the source. */
function parseArgsOptions(source, from) {
  const at = source.indexOf('options: {', source.indexOf(from));
  assert.ok(at > 0, `options block after ${from}`);
  let depth = 0;
  let end = at + 'options: '.length;
  for (; end < source.length; end++) {
    if (source[end] === '{') depth++;
    else if (source[end] === '}' && --depth === 0) break;
  }
  const block = source.slice(at, end);
  return new Set([...block.matchAll(/^\s+'?([a-z][\w-]*)'?\s*:\s*\{/gm)].map((m) => m[1]));
}

const cliSrc = read(join(action, 'src', 'cli.mjs'));
const lintSrc = read(join(action, 'src', 'lint.mjs'));
const MAIN = parseArgsOptions(cliSrc, 'export async function main');
const LINT = parseArgsOptions(lintSrc, 'export async function lintCommand');
const SUBCOMMANDS = new Set([...cliSrc.matchAll(/command === '([a-z]+)'/g)].map((m) => m[1]));
if (/argv\[0\] === 'lint'/.test(cliSrc)) SUBCOMMANDS.add('lint');
const HELPER_OWN = new Set(['headcount', 'dry-run', 'replace-stack']);
const flagsOf = (s) => [...s.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((m) => m[1]);

test('the CLI facts this test reads are there', () => {
  for (const s of ['run', 'export', 'prepare', 'lint']) assert.ok(SUBCOMMANDS.has(s), s);
  for (const f of ['test-command', 'out-dir', 'json', 'check', 'port']) assert.ok(MAIN.has(f), f);
  for (const f of ['base', 'diff-file', 'src', 'exclude', 'json']) assert.ok(LINT.has(f), f);
});

test('frontmatter follows the Agent Skills specification', { skip }, () => {
  const { meta, body } = frontmatter(read(join(SKILL, 'SKILL.md')));
  const allowed = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
  for (const k of Object.keys(meta)) assert.ok(allowed.has(k), `unknown frontmatter key ${k}`);
  assert.match(meta.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(meta.name.length <= 64);
  assert.equal(meta.name, basename(SKILL), 'name matches the folder');
  assert.ok(meta.description.length >= 1 && meta.description.length <= 1024, `description is ${meta.description.length} chars`);
  assert.match(meta.description, /Use when/, 'the description says when to use it');
  if (meta.compatibility) assert.ok(meta.compatibility.length <= 500);
  for (const v of Object.values(meta.metadata ?? {})) assert.equal(typeof v, 'string');
  assert.ok(body.split('\n').length < 500, 'body under 500 lines');
  assert.ok(body.length / 4 < 5000, `body about ${Math.round(body.length / 4)} tokens, keep it under 5000`);
});

test('every file SKILL.md points at exists, and the helper has no dependencies', { skip }, () => {
  const text = read(join(SKILL, 'SKILL.md'));
  const refs = [...new Set([...text.matchAll(/\b((?:scripts|references)\/[\w.-]+)/g)].map((m) => m[1]))];
  assert.ok(refs.length >= 3);
  for (const r of refs) assert.ok(existsSync(join(SKILL, r)), `${r} exists`);
  const helper = read(join(SKILL, 'scripts', 'check.mjs'));
  const imports = [...helper.matchAll(/^import .* from '([^']+)';/gm)].map((m) => m[1]);
  for (const i of imports) assert.match(i, /^node:/, `${i} is a Node built-in`);
});

test('every headcount command and flag the skill names exists in the CLI', { skip }, () => {
  for (const { file, text } of skillTexts()) {
    // `headcount <sub> ...` up to the end of the code span or line
    for (const m of text.matchAll(/(?:\bheadcount|bin\/headcount\.mjs) ([a-z]+)\b([^`\n|]*)/g)) {
      if (!SUBCOMMANDS.has(m[1])) continue; // prose such as "Headcount removes"
      const allowed = m[1] === 'lint' ? LINT : MAIN;
      for (const f of flagsOf(m[2])) assert.ok(allowed.has(f), `${basename(file)}: headcount ${m[1]} --${f} is not a ${m[1]} option`);
    }
    // `check.mjs <mode> ...`
    for (const m of text.matchAll(/check\.mjs ([a-z]+)\b([^`\n|]*)/g)) {
      assert.ok(['lint', 'run', 'result'].includes(m[1]), `${basename(file)}: check.mjs ${m[1]} is not a mode`);
      const allowed = m[1] === 'lint' ? LINT : MAIN;
      for (const f of flagsOf(m[2])) assert.ok(allowed.has(f) || HELPER_OWN.has(f), `${basename(file)}: check.mjs ${m[1]} --${f}`);
    }
    // Any other --flag anywhere must be a Headcount or helper option.
    for (const f of flagsOf(text)) {
      assert.ok(MAIN.has(f) || LINT.has(f) || HELPER_OWN.has(f), `${basename(file)} names --${f}, which no command has`);
    }
  }
});

test('every environment variable the skill names is read by Headcount or the helper', { skip }, () => {
  const src = readdirSync(join(action, 'src')).map((f) => read(join(action, 'src', f))).join('\n') + read(join(SKILL, 'scripts', 'check.mjs'));
  for (const { file, text } of skillTexts()) {
    for (const [name] of text.matchAll(/\b(?:HEADCOUNT|FLAGSMITH)_[A-Z_]+\b/g)) {
      assert.ok(src.includes(name), `${basename(file)} names ${name}, which nothing reads`);
    }
  }
});

test('every lint rule and every cause has a fix in the helper and a line in SKILL.md', { skip }, async () => {
  const { LINT_FIX, CAUSE_FIX } = await import(pathToFileURL(join(SKILL, 'scripts', 'check.mjs')).href);
  const text = read(join(SKILL, 'SKILL.md'));
  assert.deepEqual(Object.keys(LINT_FIX).sort(), Object.keys(RULES).sort());
  assert.deepEqual(Object.keys(CAUSE_FIX).sort(), Object.keys(CAUSES).sort());
  for (const id of [...Object.keys(RULES), ...Object.keys(CAUSES)]) assert.ok(text.includes(`\`${id}\``), `SKILL.md names ${id}`);
});

test('the verdict row ids SKILL.md lists are the ones the engine writes', { skip }, () => {
  const engine = new Set([...read(join(action, 'src', 'verdict.mjs')).matchAll(/id: '([a-z-]+)'/g)].map((m) => m[1]));
  const line = /`id` = (.*?)with `arm`/s.exec(read(join(SKILL, 'SKILL.md')))?.[1] ?? '';
  const listed = new Set([...line.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]));
  assert.deepEqual([...listed].sort(), [...engine].sort());
});

test('the skill files carry no calendar dates', { skip }, () => {
  const months = /\b(January|February|March|April|June|July|August|September|October|November|December)\b/;
  for (const f of [...skillTexts().map((t) => t.file), join(SKILL, 'scripts', 'check.mjs')]) {
    const text = read(f);
    assert.doesNotMatch(text, /\b\d{4}-\d{2}-\d{2}\b/, basename(f));
    assert.doesNotMatch(text, months, basename(f));
  }
});

// ---- the helper, for real ------------------------------------------------------------------

const helper = (args, opts = {}) =>
  spawnSync(process.execPath, [join(SKILL, 'scripts', 'check.mjs'), ...args], { encoding: 'utf8', ...opts });

const SPEC = {
  version: 1,
  feature: { name: 'paypal_button', control_value: 'card-only', variations: [{ key: 'show-paypal', value: 'show-paypal' }] },
  experiment: { name: 'PayPal', rollout: { enabled: true, rollout_percentage: 10, split: { 'show-paypal': 50 } } },
  metrics: [{ name: 'Checkout Completion', event: 'checkout_completed', aggregation: 'occurrence' }],
};
const APP = (event) => `import flagsmith from 'flagsmith';
async function signIn(user) {
  await flagsmith.identify(user.id, {});
}
async function checkout() {
  const flag = flagsmith.getExperimentFlag('paypal_button');
  await flagsmith.flushEvents();
  flagsmith.trackEvent('${event}');
  await flagsmith.flushEvents();
  return flag;
}
export { signIn, checkout };
`;

function tempApp(event) {
  const dir = mkdtempSync(join(tmpdir(), 'hc-skill-'));
  mkdirSync(join(dir, '.headcount'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, '.headcount', 'experiment.json'), JSON.stringify(SPEC, null, 2));
  writeFileSync(join(dir, 'src', 'app.mjs'), APP(event));
  return dir;
}

test('helper lint: clean app exits 0, a near miss exits 1 with its fix', { skip }, () => {
  const ok = tempApp('checkout_completed');
  const bad = tempApp('checkoutCompleted');
  try {
    const a = helper(['lint', '--headcount', BIN], { cwd: ok });
    assert.equal(a.status, 0, a.stdout + a.stderr);
    assert.match(a.stdout, /lint: 0 errors, 0 warnings/);
    assert.match(a.stdout, /Only `run` \(exit 0\) is a green check/);
    const b = helper(['lint', '--headcount', BIN, '--cwd', bad]);
    assert.equal(b.status, 1, b.stdout + b.stderr);
    assert.match(b.stdout, /^ERROR metric-event-not-sent \[cause event-name\] src\/app\.mjs:8/m);
    assert.match(b.stdout, /fix: Send the metric's exact event name/);
  } finally {
    rmSync(ok, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
  }
});

test('helper lint: no experiment file is exit 2, and a missing CLI is exit 2 with no npx', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-skill-'));
  try {
    const a = helper(['lint', '--headcount', BIN, '--cwd', dir]);
    assert.equal(a.status, 2);
    const b = helper(['lint', '--headcount', join(dir, 'nope.mjs')]);
    assert.equal(b.status, 2);
    assert.match(b.stderr, /Headcount CLI not found/);
    assert.match(b.stderr, /Do not run `npx headcount`/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('helper run: --dry-run builds a command the CLI accepts; no Docker is exit 2 before anything starts', { skip }, () => {
  const dir = tempApp('checkout_completed');
  try {
    const d = helper(['run', '--headcount', BIN, '--cwd', dir, '--test-command', 'npx playwright test', '--workers', '2', '--dry-run']);
    assert.equal(d.status, 0, d.stderr);
    const cmd = d.stdout.trim();
    for (const f of ['--json', '--no-color', '--out-dir', '--test-command', '--workers']) assert.ok(cmd.includes(f), f);
    for (const f of flagsOf(cmd)) assert.ok(MAIN.has(f), `the helper passes --${f}, which run does not have`);
    assert.ok(!cmd.includes('--dry-run') && !cmd.includes('--headcount '), 'helper flags are not passed on');

    const noTests = helper(['run', '--headcount', BIN, '--cwd', dir]);
    assert.equal(noTests.status, 2);
    assert.match(noTests.stderr, /run needs --test-command/);

    const env = { ...process.env, HEADCOUNT_CHECK_DOCKER: join(dir, 'no-docker-here') };
    const n = helper(['run', '--headcount', BIN, '--cwd', dir, '--test-command', 'npx playwright test'], { env });
    assert.equal(n.status, 2);
    assert.match(n.stdout, /Docker is not available/);
    assert.match(n.stdout, /Do not report the experiment as checked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runDir(result) {
  const dir = mkdtempSync(join(tmpdir(), 'hc-skill-run-'));
  if (result) writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
  return dir;
}

test('helper result: pass, fail with a cause, fail with none, and no verdict', { skip }, () => {
  const rows = (status) => [
    { id: 'exposures', arm: 'control', status: 'pass', text: '26 of 26 tracer exposures counted' },
    { id: 'conversions', arm: 'show-paypal', metric: 'Checkout Completion', status, text: '0 of 19 conversions counted for checkout_completed' },
    { id: 'sample-ratio', arm: 'all', status: 'info', text: 'srm_p_value is null.' },
  ];
  const base = { run: 'r1', tracers: 52, unfinished: 0, timing: { total: 47351 }, notes: [] };
  const dirs = [
    runDir({ ...base, passed: true, rows: rows('pass'), causes: [] }),
    runDir({ ...base, passed: false, rows: rows('fail'), causes: [{ id: 'event-name', because: 'Metric expects checkout_completed, app sends checkoutCompleted.', location: { file: 'public/app.mjs', line: 68, text: 'x', kind: 'add' } }] }),
    runDir({ ...base, passed: false, rows: [...rows('pass'), { id: 'coverage', arm: 'all', status: 'fail', text: 'no journey journaled an event' }], causes: [] }),
    runDir(null),
  ];
  try {
    const [p, f, n, none] = dirs.map((d) => helper(['result', d]));
    assert.equal(p.status, 0);
    assert.match(p.stdout, /^PASS \(exit 0\)  run r1, 52 tracers, boot to verdict 47\.4 s/);
    assert.equal(f.status, 1);
    assert.match(f.stdout, /failing: conversions show-paypal Checkout Completion: 0 of 19/);
    assert.match(f.stdout, /cause event-name: .* at public\/app\.mjs:68 \(added line\)/);
    assert.match(f.stdout, /fix: Same fix as lint `event-near-miss`/);
    assert.equal(n.status, 1);
    assert.match(n.stdout, /coverage: The tests' journal\(\) lines name no metric event/);
    assert.match(n.stdout, /No cause was named: do not guess a fix/);
    assert.equal(none.status, 2);
    assert.match(none.stdout, /did not reach a verdict/);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});

const sample = join(action, '..', 'sample-app');
const recorded = join(sample, '.run', 'bench', 'paypal-only-event-name');

test('helper lint on the real sample app is clean', { skip: skip || (!existsSync(join(sample, '.headcount', 'experiment.json')) && 'sample app not present') }, () => {
  const r = helper(['lint', '--headcount', BIN, '--cwd', sample]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /lint: 0 errors, 0 warnings/);
});

test('helper result on the recorded red run matches references/EXAMPLES.md', { skip: skip || (!existsSync(join(recorded, 'result.json')) && 'recorded benchmark run not present') }, () => {
  const r = helper(['result', recorded]);
  assert.equal(r.status, 1);
  const examples = read(join(SKILL, 'references', 'EXAMPLES.md'));
  const lines = r.stdout.trim().split(/\r?\n/).filter((l) => !l.startsWith('files: '));
  for (const l of lines) assert.ok(examples.includes(l), `EXAMPLES.md has: ${l}`);
});
