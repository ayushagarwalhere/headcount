// `headcount init`: set Headcount up in an app's repository with one command.
//
// It reads the app (package.json, Playwright and the journey spec, the experiment flag and the
// events the source sends, an existing .headcount/experiment.json), then writes the workflow,
// exports the experiment when credentials are given, copies the tracer helper, and ends with a
// checklist. It never overwrites a file that differs without --yes; it prints the diff instead.
//
// Exit codes: 0 done (or --dry-run), 1 something was left undone (a file that differs was not
// overwritten, the export failed), 2 could not run (bad options, no package.json).

import { parseArgs } from 'node:util';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { resolve, join, dirname, relative, sep, basename } from 'node:path';
import { c, setColour, HeadcountError } from './ui.mjs';
import { collectFiles } from './lint.mjs';
import { lintSourcesWithoutExport } from './lint-source.mjs';
import { exportCommand } from './export.mjs';

export const NPX = 'npx -y github:ayushagarwalhere/headcount#v1';
export const ACTION = 'ayushagarwalhere/headcount/action@v1';
export const WORKFLOW = '.github/workflows/headcount.yml';
export const EXPERIMENT = '.headcount/experiment.json';
const HELPER = new URL('./tracer-helper.mjs', import.meta.url);

export const INIT_HELP = `${c.bold('init')}  Set Headcount up in this repository: writes the workflow, the experiment file
      (with credentials) and the tracer helper, then prints what is left. Run it at the repository root.
  --cwd <dir>            the repository (default: current directory)
  --test-command <cmd>   the journey test command (default: npx playwright test <detected spec>)
  --lint-only            write a lint-only workflow with SARIF upload to code scanning (no Docker)
  --api <url>            Flagsmith API base, e.g. https://api.flagsmith.com (or FLAGSMITH_API)
  --env <key>            environment key (also --environment, or FLAGSMITH_ENVIRONMENT)
  --experiment <name>    experiment name, or its flag name (default: the flag the source reads)
                         With --api, --env and FLAGSMITH_ADMIN_API_KEY (or FLAGSMITH_ADMIN_TOKEN)
                         init runs the export. The key is used on this machine only.
  --yes                  overwrite files that differ (and re-export an existing experiment file)
  --dry-run              print everything init would do, write nothing
  Exit 0 done, 1 something left undone (a file that differs was kept), 2 could not run.
`;

// ---- detection ---------------------------------------------------------------------------

const rel = (root, abs) => relative(root, abs).split(sep).join('/');
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

const SPEC_SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', 'playwright-report', 'test-results', '.next', '.nuxt', 'vendor']);
const SPEC_FILE = /\.(spec|test)\.[cm]?[jt]sx?$/;

function walk(dir, found = [], depth = 0) {
  if (depth > 8) return found;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return found;
  }
  for (const name of names) {
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!SPEC_SKIP.has(name)) walk(abs, found, depth + 1);
    } else if (SPEC_FILE.test(name)) found.push(abs);
  }
  return found;
}

/** What init knows about the app before it writes anything. */
export function detect(cwd) {
  const pkg = readJson(join(cwd, 'package.json'));
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const lock = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'].find((f) => existsSync(join(cwd, f))) ?? null;
  const manager = lock === 'pnpm-lock.yaml' ? 'pnpm' : lock === 'yarn.lock' ? 'yarn' : 'npm';

  const config = ['playwright.config.ts', 'playwright.config.mjs', 'playwright.config.js', 'playwright.config.cjs', 'playwright.config.mts'].find((f) => existsSync(join(cwd, f))) ?? null;
  const pwVersion = deps['@playwright/test'] ?? deps.playwright ?? null;
  const playwright = Boolean(pwVersion || config);

  // The journey spec: Playwright specs under testDir; prefer one already set up, then one that
  // names the experiment's flag or events, then the first.
  let testDir = '.';
  if (config) {
    const m = /testDir\s*:\s*['"`]([^'"`]+)['"`]/.exec(readFileSync(join(cwd, config), 'utf8'));
    if (m) testDir = m[1];
  }

  const files = collectFiles(cwd);
  const scan = files.length ? lintSourcesWithoutExport({ files }) : { experimentFlags: [], sent: {} };
  const flags = scan.experimentFlags ?? [];
  const events = Object.keys(scan.sent ?? {});

  let spec = null;
  if (playwright) {
    const specs = walk(resolve(cwd, testDir))
      .map((abs) => ({ abs, path: rel(cwd, abs), text: readFileSync(abs, 'utf8') }))
      .filter((s) => /@playwright\/test|['"]playwright['"]/.test(s.text))
      .sort((a, b) => a.path.localeCompare(b.path));
    const usesHelper = (s) => /from\s+['"]\.\/headcount(\.m?js)?['"]/.test(s.text);
    const names = [...flags, ...events];
    spec =
      specs.find(usesHelper) ??
      specs.find((s) => names.some((n) => s.text.includes(n))) ??
      specs.find((s) => /checkout|journey|purchase|signup|sign-up/i.test(s.path)) ??
      specs[0] ??
      null;
    if (spec) spec = { path: spec.path, usesHelper: usesHelper(spec), usesTracers: /\btracers\s*\(/.test(spec.text) };
  }

  return {
    cwd,
    pkg: pkg ? { name: pkg.name ?? basename(cwd) } : null,
    lock,
    manager,
    playwright,
    pwVersion,
    config,
    spec,
    flags,
    events,
    sent: scan.sent ?? {},
    sourceDirs: sourcePaths(files.map((f) => f.rel)),
    files: files.length,
    experiment: existsSync(join(cwd, EXPERIMENT)),
    journey: existsSync(join(cwd, '.headcount/journey.json')),
  };
}

/** Path filter entries: each top-level folder that holds source as `dir/**`, root files by name. */
function sourcePaths(rels) {
  const out = new Set();
  for (const r of rels) {
    const [head, ...rest] = r.split('/');
    if (/^playwright\.config\./.test(head)) continue;
    out.add(rest.length ? `${head}/**` : head);
  }
  return [...out].sort();
}

// ---- the workflow --------------------------------------------------------------------------

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

function installSteps(d) {
  const steps = [];
  if (d.manager === 'pnpm') steps.push('      - uses: pnpm/action-setup@v4');
  steps.push('      - uses: actions/setup-node@v4', '        with:', '          node-version: 22');
  if (d.lock) steps.push(`          cache: ${d.manager}`);
  if (d.manager === 'pnpm') steps.push('      - run: pnpm install --frozen-lockfile');
  else if (d.manager === 'yarn') steps.push('      - run: yarn install --frozen-lockfile');
  else steps.push(`      - run: ${d.lock ? 'npm ci' : 'npm install'}`);
  return steps;
}

export function fullWorkflow(d, { testCommand, driver }) {
  const paths = [...d.sourceDirs];
  if (d.spec) {
    const dir = d.spec.path.split('/').slice(0, -1).join('/');
    paths.push(dir ? `${dir}/**` : d.spec.path);
  }
  paths.push('.headcount/**', 'package*.json');
  const unique = [...new Set(paths)];
  const pw = d.playwright && driver !== 'http';
  return [
    'name: Headcount',
    '',
    '# The full check: boots open-source Flagsmith in Docker, runs the journey test as tracers and',
    '# fails the pull request when Flagsmith stops counting an arm. Written by `headcount init`.',
    'on:',
    '  pull_request:',
    '    # Path filter: run only when code that can touch flags or events changes.',
    '    paths:',
    ...unique.map((p) => `      - ${q(p)}`),
    '',
    'jobs:',
    '  experiment-still-counted:',
    '    runs-on: ubuntu-latest',
    '    # pull-requests: write lets Headcount post one-click fix suggestions on the changed line.',
    '    permissions:',
    '      contents: read',
    '      pull-requests: write',
    '    timeout-minutes: 15',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    ...installSteps(d),
    ...(pw ? ['      - run: npx playwright install --with-deps chromium'] : []),
    `      - uses: ${ACTION}`,
    '        with:',
    `          experiment: ${EXPERIMENT}`,
    ...(driver === 'http' ? ['          driver: http'] : [`          test-command: ${testCommand}`]),
    '',
  ].join('\n');
}

export function lintWorkflow(d) {
  return [
    'name: Headcount lint',
    '',
    '# Static pre-flight: reads the source, no Docker, no Flagsmith. Fails the pull request on lint',
    '# errors and puts the findings in GitHub code scanning. Written by `headcount init --lint-only`.',
    'on:',
    '  pull_request:',
    '    paths:',
    ...[...d.sourceDirs, '.headcount/**', 'package*.json'].map((p) => `      - ${q(p)}`),
    '',
    'jobs:',
    '  lint:',
    '    runs-on: ubuntu-latest',
    '    permissions:',
    '      contents: read',
    '      security-events: write',
    '    steps:',
    '      - uses: actions/checkout@v4',
    `      - uses: ${ACTION}`,
    '        with:',
    '          lint: only',
    '          lint-sarif: headcount-lint.sarif',
    '      # Upload even when lint fails the job, so the findings reach code scanning.',
    '      - uses: github/codeql-action/upload-sarif@v3',
    '        if: always()',
    '        with:',
    '          sarif_file: headcount-lint.sarif',
    '          category: headcount-lint',
    '',
  ].join('\n');
}

// ---- a small line diff -----------------------------------------------------------------------

/** Unified-style diff of two texts: changed lines with 2 lines of context, gaps shown as "...". */
export function lineDiff(before, after) {
  const a = before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push([' ', a[i++], j++]);
    else if (i < n && (j >= m || lcs[i + 1][j] >= lcs[i][j + 1])) ops.push(['-', a[i++]]);
    else ops.push(['+', b[j++]]);
  }
  const keep = new Set();
  ops.forEach((op, k) => {
    if (op[0] !== ' ') for (let x = k - 2; x <= k + 2; x++) keep.add(x);
  });
  const out = [];
  let gap = false;
  ops.forEach((op, k) => {
    if (!keep.has(k)) {
      if (!gap) out.push(c.grey('  ...'));
      gap = true;
      return;
    }
    gap = false;
    const line = `${op[0]} ${op[1]}`;
    out.push(op[0] === '+' ? c.green(line) : op[0] === '-' ? c.red(line) : c.grey(line));
  });
  return out.join('\n');
}

// ---- running it ----------------------------------------------------------------------------

const indent = (text, by = '    ') => text.replace(/\n$/, '').split('\n').map((l) => by + l).join('\n');

/**
 * Set Headcount up in `cwd`. Returns { code, written, kept, left }.
 * `exportFn` is the export step (tests pass a fake); `log` receives each output line.
 */
export async function init(opts = {}, { log = console.log, exportFn = exportCommand, env = process.env } = {}) {
  const cwd = resolve(opts.cwd ?? '.');
  if (!existsSync(cwd)) throw new HeadcountError(`${cwd} does not exist.`, 'Pass --cwd with your repository folder.');
  if (!existsSync(join(cwd, 'package.json'))) {
    throw new HeadcountError(`No package.json in ${cwd}.`, 'Run headcount init at the root of a JavaScript or TypeScript app (or pass --cwd).');
  }
  const dry = Boolean(opts.dryRun);
  const will = (done, todo) => (dry ? todo : done);
  const d = detect(cwd);
  const written = [];
  const kept = [];
  const left = [];
  let code = 0;

  log(`${c.bold('headcount init')}  ${cwd}${dry ? c.yellow('  (dry run: nothing is written)') : ''}`);
  log('');
  log(c.bold('Detected'));
  const row = (k, v) => log(`  ${k.padEnd(17)}${v}`);
  row('package.json', `${d.pkg.name} (${d.manager}${d.lock ? `, ${d.lock}` : ', no lockfile'})`);
  row('Playwright', d.playwright ? `yes${d.pwVersion ? `, @playwright/test ${d.pwVersion}` : ''}${d.config ? `, ${d.config}` : ''}` : 'no');
  if (d.playwright) row('Journey spec', d.spec ? `${d.spec.path}${d.spec.usesHelper ? ' (already imports headcount.mjs)' : ''}` : c.yellow('none found'));
  row('Experiment flag', d.flags.length ? `${d.flags.join(', ')} (read with getExperimentFlag())` : c.yellow(`none found in ${d.files} source files`));
  row('Events sent', d.events.length ? d.events.map((e) => `${e} (${d.sent[e].join(', ')})`).join('; ') : c.yellow('none found'));
  row('Experiment file', d.experiment ? `${EXPERIMENT} (exists)` : `none yet (${EXPERIMENT})`);
  if (d.journey) row('HTTP journey', '.headcount/journey.json (exists)');
  log('');

  // Which workflow: lint-only on request; the full check when there is a journey to run.
  const testCommand = opts.testCommand ?? (d.spec ? `npx playwright test ${d.spec.path}` : null);
  let mode = opts.lintOnly ? 'lint' : testCommand ? 'full' : d.journey ? 'http' : 'lint';
  const fallback = !opts.lintOnly && mode === 'lint';

  /** Write a file unless an existing one differs (then print the diff and keep it, unless --yes). */
  const put = (path, content, what, { show = true } = {}) => {
    const abs = join(cwd, path);
    if (existsSync(abs)) {
      const now = readFileSync(abs, 'utf8');
      if (now.replace(/\r\n/g, '\n') === content) {
        log(`  ${c.green('ok'.padEnd(6))} ${path} is already up to date`);
        kept.push(path);
        return true;
      }
      if (!opts.yes) {
        log(`  ${c.yellow('kept'.padEnd(6))} ${path} exists and differs; not overwritten. What init would change:`);
        log(indent(lineDiff(now, content)));
        log(`         Rerun with --yes to overwrite it.`);
        left.push(`${path}: review the diff above, then rerun with --yes to overwrite it`);
        code = 1;
        return false;
      }
    }
    if (!dry) {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    log(`  ${c.green(will('wrote', 'would write').padEnd(6))} ${path} (${what})`);
    if (dry && show) log(indent(content));
    written.push(path);
    return true;
  };

  // 1. The workflow.
  log(c.bold('Workflow'));
  if (fallback) {
    log(`  No journey test found (no Playwright spec, no --test-command, no .headcount/journey.json),`);
    log(`  so init writes the lint-only workflow. The full check needs end-to-end tests: pass`);
    log(`  --test-command, or describe an HTTP journey (docs/server-side.md), and run init again.`);
  }
  const workflow = mode === 'lint' ? lintWorkflow(d) : fullWorkflow(d, { testCommand, driver: mode === 'http' ? 'http' : 'tests' });
  const what = mode === 'lint' ? 'lint only, SARIF to code scanning' : mode === 'http' ? 'full check, HTTP journey driver' : `full check: ${testCommand}`;
  put(WORKFLOW, workflow, what);
  log('');

  // 2. The experiment file.
  log(c.bold('Experiment file'));
  const api = opts.api ?? env.FLAGSMITH_API;
  const environment = opts.env ?? env.FLAGSMITH_ENVIRONMENT;
  const experiment = opts.experiment ?? (d.flags.length === 1 ? d.flags[0] : null);
  const token = env.FLAGSMITH_ADMIN_TOKEN;
  const apiKey = env.FLAGSMITH_ADMIN_API_KEY;
  const exportLine = `${NPX} export --api ${api ?? 'https://api.flagsmith.com'} --environment ${environment ?? '<environment key>'} --experiment ${JSON.stringify(experiment ?? '<experiment name>')}`;
  const keyNote = `The admin key is used on this machine only and never goes into CI: the workflow reads the committed file, which holds no keys${mode === 'lint' ? '' : ', and boots its own throwaway Flagsmith'}.`;
  const credsGiven = Boolean(api || opts.env);
  const canExport = Boolean(api && environment && experiment && (token || apiKey));
  if (d.experiment && !(opts.yes && canExport)) {
    log(`  ${c.green('ok')}     ${EXPERIMENT} exists; kept. \`${NPX} export --check\` (same options) compares it with the live experiment.`);
    kept.push(EXPERIMENT);
  } else if (canExport) {
    if (dry) {
      log(`  would run: ${exportLine}`);
      log(`  The credential comes from ${token ? 'FLAGSMITH_ADMIN_TOKEN' : 'FLAGSMITH_ADMIN_API_KEY'}. ${keyNote}`);
      written.push(EXPERIMENT);
    } else {
      try {
        await exportFn({ api, token, apiKey, environment, experiment, out: join(cwd, EXPERIMENT), check: false });
        log(`  ${c.green('wrote')}  ${EXPERIMENT} from experiment ${JSON.stringify(experiment)}. Commit it; it holds no keys.`);
        written.push(EXPERIMENT);
      } catch (err) {
        log(`  ${c.red('failed')} the export: ${err.message}`);
        if (err.hint) log(`         next: ${err.hint}`);
        left.push(`${EXPERIMENT}: fix the error above and run: ${exportLine}`);
        code = 1;
      }
    }
  } else {
    if (credsGiven) {
      const missing = [!api && '--api', !environment && '--env', !experiment && '--experiment', !(token || apiKey) && 'FLAGSMITH_ADMIN_API_KEY (or FLAGSMITH_ADMIN_TOKEN) in the environment'].filter(Boolean);
      log(`  ${c.yellow('skipped')} the export: missing ${missing.join(', ')}.`);
    }
    log(`  Run this once on your machine, then commit the file:`);
    log('');
    log(`    export FLAGSMITH_ADMIN_API_KEY=...   # or FLAGSMITH_ADMIN_TOKEN`);
    log(`    ${exportLine}`);
    log(`    git add ${EXPERIMENT}`);
    log('');
    log(`  ${keyNote}`);
    if (experiment && !opts.experiment) log(`  --experiment ${JSON.stringify(experiment)} is the flag your source reads; export finds the experiment by its flag name too.`);
    log(`  Until then lint runs source-only: the rules that compare the code with the experiment (metric event`);
    log(`  names, variation keys, the split, audience traits) are off${mode === 'lint' ? '' : ', and the full check cannot run'}.`);
    left.push(`${EXPERIMENT}: run the export command above and commit the file`);
  }
  log('');

  // 3. The tracer helper and the journey test (full check with Playwright only).
  if (mode === 'full' && d.playwright && d.spec) {
    log(c.bold('Journey test'));
    const helperPath = `${d.spec.path.split('/').slice(0, -1).join('/') || '.'}/headcount.mjs`.replace(/^\.\//, '');
    const helper = readFileSync(HELPER, 'utf8').replace(/\r\n/g, '\n');
    put(helperPath, helper, 'the tracer helper: tracers(), tracer(), progress(), journal()', { show: false });
    if (d.spec.usesHelper && d.spec.usesTracers) {
      log(`  ${c.green('ok')}     ${d.spec.path} already declares one test per tracer.`);
    } else {
      const event = d.events[0] ?? 'checkout_completed';
      log(`  Add this to ${d.spec.path}: one test per tracer, signed in as the tracer's id.`);
      log('');
      log(indent(journeySnippet({ event, flag: d.flags[0] })));
      log('');
      log(`  Outside Headcount tracers() is [1], so a normal test run still runs the journey once.`);
      log(`  The app must read its Flagsmith URL and environment key from the environment (FLAGSMITH_URL,`);
      log(`  FLAGSMITH_ENVIRONMENT_KEY); docs/setup.md has the details.`);
      left.push(`${d.spec.path}: add the tracer lines above to the journey test`);
    }
    log('');
  } else if (mode === 'full' && !d.playwright) {
    log(c.bold('Journey test'));
    log(`  ${testCommand} is not a Playwright test, so no helper was copied. Each run of the journey must`);
    log(`  sign in as hc-$HEADCOUNT_RUN-<n> and append a line to $HEADCOUNT_JOURNAL; docs/setup.md shows the protocol.`);
    left.push('the journey test: follow the tracer protocol in docs/setup.md');
    log('');
  }

  if (mode === 'lint') {
    log(c.bold('Journey test'));
    log(`  Not needed for lint. For the full check later, run init again without --lint-only.`);
    log('');
  }

  // 4. The checklist.
  log(c.bold(dry ? 'Checklist (dry run)' : 'Checklist'));
  for (const w of written) log(`  [x] ${w} ${will('written', 'would be written')}`);
  for (const k of kept) log(`  [x] ${k} already in place`);
  for (const l of left) log(`  [ ] ${l}`);
  log('');
  log(`${c.bold('Next')}  ${dry ? `run again without --dry-run, then ` : ''}${NPX} lint${opts.cwd ? ` --cwd ${opts.cwd}` : ''}`);
  log(`      then commit ${written.join(', ') || 'the files'} on a branch and open a pull request; the check runs on it.`);
  if (mode !== 'lint') log(`      The full check needs a Linux runner with Docker (ubuntu-latest).`);
  return { code, written, kept, left, mode, detected: d };
}

export function journeySnippet({ event = 'checkout_completed', flag } = {}) {
  return [
    `import { headcount, tracers, tracer, progress, journal } from './headcount.mjs';`,
    '',
    'for (const t of tracers()) {',
    "  test(headcount ? `journey (tracer ${t})` : 'journey', async ({ page }) => {",
    '    const { id } = tracer(t);',
    '    progress({ tracer: id });',
    `    // ... sign in as id, open the page that reads ${flag ?? 'the experiment flag'} ...`,
    "    const arm = await page.locator('[data-variant]').getAttribute('data-variant'); // the arm the page shows",
    '    progress({ tracer: id, arm });',
    '    // ... finish the journey ...',
    `    journal({ tracer: id, arm, events: { ${/^[A-Za-z_$][\w$]*$/.test(event) ? event : JSON.stringify(event)}: 1 } });`,
    '  });',
    '}',
  ].join('\n');
}

export async function initCommand(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        cwd: { type: 'string' },
        'test-command': { type: 'string' },
        api: { type: 'string' },
        env: { type: 'string' },
        environment: { type: 'string' },
        experiment: { type: 'string' },
        'lint-only': { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        'dry-run': { type: 'boolean' },
        'no-color': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    console.error(`${c.red('headcount init:')} ${err.message}\n`);
    console.log(INIT_HELP);
    return 2;
  }
  if (values['no-color']) setColour(false);
  if (values.help) {
    console.log(INIT_HELP);
    return 0;
  }
  try {
    const { code } = await init({
      cwd: values.cwd,
      testCommand: values['test-command'],
      api: values.api,
      env: values.env ?? values.environment,
      experiment: values.experiment,
      lintOnly: values['lint-only'],
      yes: values.yes,
      dryRun: values['dry-run'],
    });
    return code;
  } catch (err) {
    if (!(err instanceof HeadcountError)) throw err;
    console.error(`${c.red('headcount init:')} ${err.message}`);
    if (err.hint) console.error(`${c.grey('next:')} ${err.hint}`);
    return 2;
  }
}
