import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, cpSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { init, detect, lineDiff, fullWorkflow, lintWorkflow, WORKFLOW, EXPERIMENT } from '../src/init.mjs';
import { setColour } from '../src/ui.mjs';

setColour(false);

const BIN = fileURLToPath(new URL('../bin/headcount.mjs', import.meta.url));
const SAMPLE = fileURLToPath(new URL('../../sample-app/', import.meta.url));
const SKIP = new Set(['node_modules', '.github', '.headcount', 'test-results', '.run']);

/** A copy of the sample app without .github, .headcount and the tracer helper. */
function playwrightApp() {
  const dir = mkdtempSync(join(tmpdir(), 'hc-init-pw-'));
  for (const name of readdirSync(SAMPLE)) {
    if (SKIP.has(name)) continue;
    cpSync(join(SAMPLE, name), join(dir, name), { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
  }
  rmSync(join(dir, 'tests/e2e/headcount.mjs'), { force: true });
  return dir;
}

function plainApp() {
  const dir = mkdtempSync(join(tmpdir(), 'hc-init-plain-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'plain-app', dependencies: { flagsmith: '1.0.0' } }));
  mkdirSync(join(dir, 'src'));
  writeFileSync(
    join(dir, 'src/app.js'),
    `import flagsmith from 'flagsmith';\nexport async function go(user) {\n  await flagsmith.identify(user.id);\n  const v = flagsmith.getExperimentFlag('new_banner');\n  flagsmith.trackEvent('banner_clicked');\n  flagsmith.flushEvents();\n  return v;\n}\n`,
  );
  return dir;
}

async function quiet(opts, deps = {}) {
  const lines = [];
  const r = await init(opts, { log: (l) => lines.push(l), env: {}, ...deps });
  return { ...r, out: lines.join('\n') };
}

test('Playwright app: detects the spec, flag and events, writes the full workflow and the helper', async () => {
  const dir = playwrightApp();
  try {
    const d = detect(dir);
    assert.equal(d.playwright, true);
    assert.equal(d.spec.path, 'tests/e2e/checkout.spec.mjs');
    assert.deepEqual(d.flags, ['paypal_button']);
    assert.ok(d.events.includes('checkout_completed'));
    assert.equal(d.experiment, false);

    const r = await quiet({ cwd: dir });
    assert.equal(r.code, 0);
    assert.equal(r.mode, 'full');
    const wf = readFileSync(join(dir, WORKFLOW), 'utf8');
    assert.match(wf, /test-command: npx playwright test tests\/e2e\/checkout\.spec\.mjs/);
    assert.match(wf, /npx playwright install --with-deps chromium/);
    assert.match(wf, /run: npm ci/);
    assert.match(wf, /- 'tests\/e2e\/\*\*'/);
    assert.match(wf, /uses: ayushagarwalhere\/headcount\/action@v1/);
    // The helper is the sample's own copy.
    assert.equal(readFileSync(join(dir, 'tests/e2e/headcount.mjs'), 'utf8'), readFileSync(join(SAMPLE, 'tests/e2e/headcount.mjs'), 'utf8').replace(/\r\n/g, '\n'));
    // No credentials: the export command is printed, with the detected flag, and nothing is exported.
    assert.equal(existsSync(join(dir, EXPERIMENT)), false);
    assert.match(r.out, /export --api https:\/\/api\.flagsmith\.com --environment <environment key> --experiment "paypal_button"/);
    assert.match(r.out, /never goes into CI/);
    assert.match(r.out, /headcount#v1 lint/);
    assert.ok(r.left.some((l) => l.startsWith(EXPERIMENT)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a journey spec without tracers gets the lines to add, with its path and event', async () => {
  const dir = playwrightApp();
  try {
    writeFileSync(join(dir, 'tests/e2e/checkout.spec.mjs'), `import { test } from '@playwright/test';\ntest('buy', async ({ page }) => { await page.goto('/'); });\n// checkout_completed\n`);
    const r = await quiet({ cwd: dir });
    assert.match(r.out, /Add this to tests\/e2e\/checkout\.spec\.mjs/);
    assert.match(r.out, /for \(const t of tracers\(\)\)/);
    assert.match(r.out, /events: \{ checkout_completed: 1 \}/);
    assert.ok(r.left.some((l) => l.startsWith('tests/e2e/checkout.spec.mjs')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-Playwright app: falls back to the lint-only workflow and copies no helper', async () => {
  const dir = plainApp();
  try {
    const d = detect(dir);
    assert.equal(d.playwright, false);
    assert.deepEqual(d.flags, ['new_banner']);
    assert.deepEqual(d.events, ['banner_clicked']);
    const r = await quiet({ cwd: dir });
    assert.equal(r.code, 0);
    assert.equal(r.mode, 'lint');
    assert.match(r.out, /No journey test found/);
    const wf = readFileSync(join(dir, WORKFLOW), 'utf8');
    assert.match(wf, /lint: only/);
    assert.match(wf, /- 'src\/\*\*'/);
    assert.equal(existsSync(join(dir, 'tests')), false);
    assert.match(r.out, /--experiment "new_banner"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-Playwright app with --test-command gets the full workflow without the Playwright step', async () => {
  const dir = plainApp();
  try {
    const r = await quiet({ cwd: dir, testCommand: 'npm run journey' });
    const wf = readFileSync(join(dir, WORKFLOW), 'utf8');
    assert.equal(r.mode, 'full');
    assert.match(wf, /test-command: npm run journey/);
    assert.doesNotMatch(wf, /playwright install/);
    assert.match(wf, /run: npm install/); // no lockfile, so no npm ci
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing workflow is not overwritten without --yes: the diff is printed and exit is 1', async () => {
  const dir = playwrightApp();
  try {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    const mine = 'name: Mine\non: push\njobs: {}\n';
    writeFileSync(join(dir, WORKFLOW), mine);
    const r = await quiet({ cwd: dir });
    assert.equal(r.code, 1);
    assert.equal(readFileSync(join(dir, WORKFLOW), 'utf8'), mine);
    assert.match(r.out, /exists and differs; not overwritten/);
    assert.match(r.out, /- name: Mine/);
    assert.match(r.out, /\+ name: Headcount/);
    assert.ok(r.left.some((l) => l.includes('--yes')));

    const again = await quiet({ cwd: dir, yes: true });
    assert.equal(again.code, 0);
    assert.match(readFileSync(join(dir, WORKFLOW), 'utf8'), /name: Headcount/);
    // A third run finds everything in place.
    const third = await quiet({ cwd: dir });
    assert.equal(third.code, 0);
    assert.match(third.out, /already up to date/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--lint-only writes the SARIF workflow and no tracer helper', async () => {
  const dir = playwrightApp();
  try {
    const r = await quiet({ cwd: dir, lintOnly: true });
    assert.equal(r.code, 0);
    const wf = readFileSync(join(dir, WORKFLOW), 'utf8');
    assert.match(wf, /lint: only/);
    assert.match(wf, /lint-sarif: headcount-lint\.sarif/);
    assert.match(wf, /github\/codeql-action\/upload-sarif@v3/);
    assert.match(wf, /security-events: write/);
    assert.match(wf, /if: always\(\)/);
    assert.doesNotMatch(wf, /test-command/);
    assert.equal(existsSync(join(dir, 'tests/e2e/headcount.mjs')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--dry-run writes nothing and prints the workflow and the export it would run', async () => {
  const dir = playwrightApp();
  try {
    let called = false;
    const r = await quiet(
      { cwd: dir, dryRun: true, api: 'https://flagsmith.example', env: 'ENVKEY' },
      { env: { FLAGSMITH_ADMIN_API_KEY: 'k' }, exportFn: async () => (called = true) },
    );
    assert.equal(r.code, 0);
    assert.equal(called, false);
    assert.equal(existsSync(join(dir, '.github')), false);
    assert.equal(existsSync(join(dir, '.headcount')), false);
    assert.equal(existsSync(join(dir, 'tests/e2e/headcount.mjs')), false);
    assert.match(r.out, /dry run: nothing is written/);
    assert.match(r.out, /would write .github\/workflows\/headcount\.yml/);
    assert.match(r.out, /name: Headcount/);
    assert.match(r.out, /would run: .* export --api https:\/\/flagsmith\.example --environment ENVKEY --experiment "paypal_button"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with credentials init runs the export into .headcount/experiment.json', async () => {
  const dir = playwrightApp();
  try {
    let args;
    const r = await quiet(
      { cwd: dir, api: 'https://flagsmith.example', env: 'ENVKEY', experiment: 'PayPal button' },
      {
        env: { FLAGSMITH_ADMIN_API_KEY: 'secret' },
        exportFn: async (a) => {
          args = a;
          mkdirSync(join(dir, '.headcount'), { recursive: true });
          writeFileSync(a.out, '{}\n');
        },
      },
    );
    assert.equal(r.code, 0);
    assert.equal(args.apiKey, 'secret');
    assert.equal(args.environment, 'ENVKEY');
    assert.equal(args.experiment, 'PayPal button');
    assert.ok(r.written.includes(EXPERIMENT));
    assert.doesNotMatch(r.out, /secret/);
    assert.doesNotMatch(readFileSync(join(dir, WORKFLOW), 'utf8'), /secret|ENVKEY/);

    // A failed export is reported and leaves exit 1; the rest is still written.
    const failed = await quiet(
      { cwd: dir, api: 'https://flagsmith.example', env: 'ENVKEY', yes: true },
      { env: { FLAGSMITH_ADMIN_API_KEY: 'secret' }, exportFn: async () => { throw new Error('401 Unauthorized'); } },
    );
    assert.equal(failed.code, 1);
    assert.match(failed.out, /failed .*401 Unauthorized/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lineDiff marks removed and added lines and elides unchanged runs', () => {
  const a = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n');
  const b = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'X'].join('\n');
  const out = lineDiff(a, b);
  assert.match(out, /- h/);
  assert.match(out, /\+ X/);
  assert.match(out, /\.\.\./);
  assert.doesNotMatch(out, /  a$/m);
});

test('the packaged helper template matches the sample app copy', () => {
  const tpl = readFileSync(new URL('../src/tracer-helper.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(tpl, readFileSync(join(SAMPLE, 'tests/e2e/headcount.mjs'), 'utf8').replace(/\r\n/g, '\n'));
});

test('workflow generators adapt to the package manager', () => {
  const base = { sourceDirs: ['src/**'], spec: null, playwright: false };
  assert.match(fullWorkflow({ ...base, lock: 'pnpm-lock.yaml', manager: 'pnpm' }, { testCommand: 'pnpm e2e' }), /pnpm install --frozen-lockfile/);
  assert.match(fullWorkflow({ ...base, lock: 'yarn.lock', manager: 'yarn' }, { testCommand: 'yarn e2e' }), /cache: yarn/);
  assert.match(lintWorkflow(base), /- 'src\/\*\*'/);
});

test('CLI: init --help exits 0, a bad option or a folder without package.json exits 2', () => {
  const help = spawnSync(process.execPath, [BIN, 'init', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--lint-only/);
  const bad = spawnSync(process.execPath, [BIN, 'init', '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  const empty = mkdtempSync(join(tmpdir(), 'hc-init-empty-'));
  try {
    const r = spawnSync(process.execPath, [BIN, 'init', '--cwd', empty], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /No package\.json/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
  const top = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.match(top.stdout, /headcount init/);
});
