import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintSources, lint, RULES } from '../src/lint.mjs';
import { lintSarif } from '../src/sarif.mjs';
import { lintSourcesWithoutExport, experimentFlagsInSource, NEEDS_EXPORT, SOURCE_ONLY } from '../src/lint-source.mjs';

const BIN = fileURLToPath(new URL('../bin/headcount.mjs', import.meta.url));

const SPEC = {
  version: 1,
  feature: { name: 'paypal_button', control_value: 'card-only', variations: [{ key: 'show-paypal', value: 'show-paypal' }] },
  experiment: { name: 'PayPal', rollout: { enabled: true, rollout_percentage: 10, split: { 'show-paypal': 50 } } },
  metrics: [{ name: 'Checkout Completion', event: 'checkout_completed', aggregation: 'occurrence' }],
};

// identify() after the read (source-only rule), and a misspelt metric event (needs the export).
const APP = `import flagsmith from 'flagsmith';
const FLAG = 'paypal_button';
async function openCheckout(user) {
  const flag = flagsmith.getExperimentFlag(FLAG);
  await flagsmith.identify(user.id);
  flagsmith.trackEvent('checkoutCompleted');
  flagsmith.flushEvents();
  return flag;
}
`;
const files = [{ rel: 'src/app.mjs', text: APP }];

function scratch(withSpec) {
  const dir = mkdtempSync(join(tmpdir(), 'headcount-sarif-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.mjs'), APP);
  if (withSpec) {
    mkdirSync(join(dir, '.headcount'), { recursive: true });
    writeFileSync(join(dir, '.headcount', 'experiment.json'), JSON.stringify(SPEC, null, 2));
  }
  return dir;
}
const cli = (args) => spawnSync(process.execPath, [BIN, 'lint', '--no-color', ...args], { encoding: 'utf8' });

test('SARIF 2.1.0 shape: schema, one run, a driver with every rule, results that point at rules', () => {
  const r = { ...lintSources({ spec: SPEC, files }), cwd: '/repo', files: ['src/app.mjs'] };
  assert.ok(r.findings.length >= 2);
  const s = lintSarif(r, { workspace: '/repo' });
  assert.equal(s.version, '2.1.0');
  assert.match(s.$schema, /sarif-2\.1\.0/);
  assert.equal(s.runs.length, 1);
  const { driver } = s.runs[0].tool;
  assert.equal(driver.name, 'headcount-lint');
  assert.equal(typeof driver.version, 'string');
  assert.deepEqual(driver.rules.map((x) => x.id), Object.keys(RULES));
  for (const rule of driver.rules) {
    assert.equal(typeof rule.shortDescription.text, 'string');
    assert.match(rule.helpUri, /^https:\/\//);
  }
  const results = s.runs[0].results;
  assert.equal(results.length, r.findings.length);
  for (const res of results) {
    assert.ok(['error', 'warning', 'note'].includes(res.level));
    assert.equal(driver.rules[res.ruleIndex].id, res.ruleId);
    assert.equal(typeof res.message.text, 'string');
    assert.ok(res.message.text.length > 0);
    const loc = res.locations[0].physicalLocation;
    assert.equal(loc.artifactLocation.uri, 'src/app.mjs');
    assert.equal(loc.artifactLocation.uriBaseId, '%SRCROOT%');
    assert.ok(Number.isInteger(loc.region.startLine) && loc.region.startLine >= 1);
  }
  assert.ok(results.some((x) => x.ruleId === 'metric-event-not-sent' && x.level === 'error'));
  assert.ok(results.some((x) => x.ruleId === 'identify-after-read'));
  // Valid JSON round trip, nothing undefined left in it.
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
});

test('SARIF paths are relative to the workspace when lint ran in a subfolder', () => {
  const r = { findings: [{ rule: 'no-flush', level: 'warning', message: 'm', location: { file: 'public/app.mjs', line: 3 } }], cwd: '/repo/web', files: [] };
  const uri = lintSarif(r, { workspace: '/repo' }).runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri;
  assert.equal(uri, 'web/public/app.mjs');
  // A diff line is already repository-relative.
  const d = { ...r, findings: [{ ...r.findings[0], change: { file: 'web/public/app.mjs', line: 9 } }] };
  const loc = lintSarif(d, { workspace: '/repo' }).runs[0].results[0].locations[0].physicalLocation;
  assert.equal(loc.artifactLocation.uri, 'web/public/app.mjs');
  assert.equal(loc.region.startLine, 9);
});

test('SARIF with no findings is still a valid empty run', () => {
  const s = lintSarif({ findings: [], cwd: '/repo', files: [] }, { workspace: '/repo' });
  assert.deepEqual(s.runs[0].results, []);
});

test('the rule split: every rule is either source-only or needs the export', () => {
  assert.deepEqual([...NEEDS_EXPORT, ...SOURCE_ONLY].sort(), Object.keys(RULES).sort());
});

test('without the export: source rules run, export rules are off, flags come from getExperimentFlag()', () => {
  assert.deepEqual(experimentFlagsInSource(files), ['paypal_button']);
  const r = lintSourcesWithoutExport({ files });
  const rules = r.findings.map((f) => f.rule);
  assert.ok(rules.includes('identify-after-read'), rules.join());
  for (const rule of rules) assert.ok(SOURCE_ONLY.includes(rule), rule);
  assert.deepEqual(r.unmatchedEvents, []);
});

test('lint() with no experiment file at the default path runs source-only; a chosen path still errors', () => {
  const dir = scratch(false);
  try {
    const r = lint({ cwd: dir });
    assert.equal(r.sourceOnly, true);
    assert.equal(r.experiment, null);
    assert.ok(r.errors >= 1);
    assert.throws(() => lint({ cwd: dir, experiment: 'exp/other.json' }), /No experiment file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: --format sarif prints SARIF, --sarif writes it, --source-only skips the export, bad format exits 2', () => {
  const dir = scratch(true);
  try {
    let p = cli(['--cwd', dir, '--format', 'sarif']);
    assert.equal(p.status, 1, p.stderr);
    const s = JSON.parse(p.stdout);
    assert.equal(s.version, '2.1.0');
    assert.ok(s.runs[0].results.some((x) => x.ruleId === 'metric-event-not-sent'));
    const file = join(dir, 'out.sarif');
    p = cli(['--cwd', dir, '--json', '--sarif', file]);
    assert.equal(p.status, 1);
    assert.equal(JSON.parse(p.stdout).sourceOnly, false);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, '2.1.0');
    p = cli(['--cwd', dir, '--source-only', '--json']);
    const j = JSON.parse(p.stdout);
    assert.equal(j.sourceOnly, true);
    assert.ok(!j.findings.some((f) => NEEDS_EXPORT.includes(f.rule)));
    assert.match(p.stderr, /Source-only/);
    p = cli(['--cwd', dir, '--source-only']);
    assert.match(p.stdout, /Source-only: no experiment file read/);
    p = cli(['--cwd', dir, '--format', 'xml']);
    assert.equal(p.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
