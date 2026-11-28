// The planted-fault benchmark.
//
// For the unchanged app and for every patch in faults/, in a temporary copy:
//   stock pipeline  the app's unit tests, plus the status Flagsmith's dashboard shows for the
//                   experiment during the run
//   Headcount       the full check, boot to verdict (Playwright journeys, or the HTTP driver
//                   against the checkout API for cases with driver: 'http')
// Writes .run/bench/results.md and results.json (git-ignored; regenerate by re-running).
//
//   node faults/bench.mjs [--only id,id] [--workers 3] [--headcount ../action/bin/headcount.mjs]

import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import os, { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { FAULTS } from './faults.mjs';
import { withLabLock } from './lab-lock.mjs';

const { values } = parseArgs({
  options: {
    only: { type: 'string' },
    workers: { type: 'string', default: '2' },
    'min-per-arm': { type: 'string', default: '15' },
    headcount: { type: 'string' },
    port: { type: 'string', default: '8300' },
  },
});

const app = fileURLToPath(new URL('..', import.meta.url));
const headcountBin = resolve(values.headcount ?? join(app, '..', 'action', 'bin', 'headcount.mjs'));
const outRoot = join(app, '.run', 'bench');
mkdirSync(outRoot, { recursive: true });
// A stale table must never be pasted into the README: it is rebuilt at the end of every run.
rmSync(join(outRoot, 'results.md'), { force: true });
rmSync(join(outRoot, 'results.json'), { force: true });

// Two baselines: the browser storefront (Playwright) and the checkout API (HTTP driver, the
// server-side SDK evaluating locally). Each fault runs through the driver its code path needs.
const allCases = [
  { id: 'unchanged', cause: null, title: 'No change (baseline)', baseline: true },
  { id: 'unchanged-http', cause: null, title: 'No change (baseline), checkout API', baseline: true, driver: 'http' },
  ...FAULTS,
];
const cases = allCases.filter(
  (f) => !values.only || values.only.split(',').includes(f.id),
);

/** Added lines per file in a unified diff (non-blank ones), to check a patch really applied. */
function parseAdded(patch) {
  const out = [];
  let file = null;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '').trim();
    else if (file && line.startsWith('+') && line.slice(1).trim()) out.push({ file, text: line.slice(1) });
  }
  return out;
}

const fmt = (ms) => (ms == null ? 'n/a' : ms < 60000 ? `${(ms / 1000).toFixed(0)} s` : `${Math.floor(ms / 60000)} min ${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')} s`);

function copyApp(id) {
  // Outside the repository, so the copy's tests never touch the real working tree.
  const dir = join(tmpdir(), `headcount-bench-${id}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(app, dir, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.run|test-results|playwright-report)([\\/]|$)/.test(src.slice(app.length - 1)),
  });
  symlinkSync(join(app, 'node_modules'), join(dir, 'node_modules'), 'junction');
  return dir;
}

const results = [];
for (const fault of cases) {
  console.log(`\n=== ${fault.id}: ${fault.title}`);
  const dir = copyApp(fault.id);
  const patch = fault.baseline ? null : join(app, 'faults', `${fault.id}.patch`);
  if (patch) {
    // The copy may sit inside another git working tree (a home directory under git, for example).
    // From a subdirectory, `git apply` silently skips paths outside it, so stop git from looking
    // upward, then prove every added line landed.
    const applied = spawnSync('git', ['apply', '--verbose', patch], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) },
    });
    if (applied.status !== 0) throw new Error(`patch ${fault.id} did not apply: ${applied.stderr}`);
    const missing = parseAdded(readFileSync(patch, 'utf8')).filter(({ file, text }) => !readFileSync(join(dir, file), 'utf8').includes(text));
    if (missing.length) throw new Error(`patch ${fault.id} did not change ${missing[0].file}: "${missing[0].text}" is absent`);
    console.log(`patch applied: ${applied.stderr.split('\n').filter((l) => l.startsWith('Applied')).join('; ')}`);
  }

  // Stock pipeline: unit tests.
  let t = Date.now();
  const unit = spawnSync('npm', ['test'], { cwd: dir, shell: true, encoding: 'utf8' });
  const unitMs = Date.now() - t;

  // Headcount.
  const runId = `b${fault.id.replace(/[^a-z0-9]/g, '').slice(0, 6)}${Math.random().toString(16).slice(2, 5)}`;
  const outDir = join(outRoot, fault.id);
  rmSync(outDir, { recursive: true, force: true });
  t = Date.now();
  const driverArgs = fault.driver === 'http' ? ['--driver', 'http'] : ['--test-command', 'npx playwright test'];
  const args = [headcountBin, 'run', '--cwd', dir, ...driverArgs, '--workers', values.workers, '--min-per-arm', values['min-per-arm'], '--port', values.port, '--run-id', runId, '--out-dir', outDir, '--no-color'];
  if (patch) args.push('--diff-file', patch);
  // One Flagsmith stack at a time on a shared machine: hold the lab lock for the run.
  const hc = await withLabLock(() => spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const wallMs = Date.now() - t;
  writeFileSync(join(outRoot, `${fault.id}.log`), `${hc.stdout}\n${hc.stderr}`);
  const result = existsSync(join(outDir, 'result.json')) ? JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8')) : null;
  const causeIds = (result?.causes ?? []).map((c) => c.id);
  const row = {
    id: fault.id,
    title: fault.title,
    expectedCause: fault.cause,
    driver: fault.driver ?? 'tests',
    unitTests: unit.status === 0 ? 'pass' : 'fail',
    unitMs,
    dashboard: result?.dashboardStatus ?? 'n/a',
    stockCaught: unit.status !== 0,
    headcountExit: hc.status,
    headcountCaught: hc.status === 1,
    causes: causeIds,
    causeNamed: fault.cause ? causeIds.includes(fault.cause) : null,
    firstCause: result?.causes?.[0] ?? null,
    bootToVerdictMs: result?.timing?.total ?? null,
    wallMs,
    timing: result?.timing ?? null,
    tracers: result?.tracers ?? null,
    minPerArm: Number(values['min-per-arm']),
    workers: Number(values.workers),
    causeTitles: (result?.causes ?? []).map((c) => c.title),
    perArm: result?.perArm ?? null,
    speed: result?.speed ?? null,
  };
  results.push(row);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'row.json'), JSON.stringify(row, null, 1));
  console.log(
    `unit tests ${row.unitTests}; dashboard ${row.dashboard}; Headcount exit ${hc.status} (${row.headcountCaught ? 'FAIL' : hc.status === 0 ? 'PASS' : 'ERROR'}), causes [${causeIds.join(', ')}], boot to verdict ${fmt(row.bootToVerdictMs)}`,
  );
  rmSync(dir, { recursive: true, force: true });
}

// ---- table ----
// Every case run so far, in this invocation or an earlier one, from its saved row.
results.length = 0;
for (const f of allCases) {
  const p = join(outRoot, f.id, 'row.json');
  if (existsSync(p)) results.push(JSON.parse(readFileSync(p, 'utf8')));
}
// The static pre-check's verdict on the same patch, from faults/lint-bench.mjs when it has run
// (lint reads source only, so both baselines share the one unchanged-source row).
const lintRows = (() => {
  const p = join(app, '.run', 'lint-bench', 'results.json');
  if (!existsSync(p)) return null;
  return new Map(JSON.parse(readFileSync(p, 'utf8')).rows.map((r) => [r.id, r]));
})();
const lintOf = (id) => lintRows?.get(allCases.find((f) => f.id === id)?.baseline ? 'unchanged' : id) ?? null;
const lintLabel = (l) => (!l ? 'not run' : l.exit === 1 ? `error: ${l.causes.join(', ')}` : l.flagged ? `warning only: ${l.causes.join(', ')}` : 'clean');
const label = (r) => (r.headcountExit === 1 ? 'Fails the PR' : r.headcountExit === 0 ? 'Passes' : `Error (exit ${r.headcountExit})`);
const pathOf = (id) => (allCases.find((f) => f.id === id)?.driver === 'http' ? 'server, local eval' : 'browser');
const lines = [];
lines.push('| Planted pull request | Cause (Flagsmith troubleshooting list) | Path | Stock pipeline: unit tests / dashboard | Lint (static) | Headcount | Causes Headcount named | Tracers per arm (floor) | Boot to verdict |');
lines.push('|---|---|---|---|---|---|---|--:|--:|');
for (const r of results) {
  const fault = allCases.find((f) => f.id === r.id);
  const names = (r.causeTitles ?? (r.firstCause ? [r.firstCause.title] : [])).join('; ') || 'none';
  lines.push(
    `| ${r.title} | ${fault.doc ?? 'none'} | ${pathOf(r.id)} | ${r.unitTests} / ${r.dashboard} | ${lintLabel(lintOf(r.id))} | ${label(r)} | ${names} | ${r.minPerArm ?? 60} | ${fmt(r.bootToVerdictMs)} |`,
  );
}
const faults = results.filter((r) => r.expectedCause);
const caughtHC = faults.filter((r) => r.headcountCaught).length;
const caughtStock = faults.filter((r) => r.stockCaught).length;
const named = faults.filter((r) => r.causeNamed).length;
const lintSeen = faults.filter((r) => lintOf(r.id));
const summary = [
  `Planted faults with a cause from the list: ${faults.length}.`,
  `Stock pipeline caught before merge: ${caughtStock} of ${faults.length}.`,
  lintSeen.length ? `Lint (static, no Flagsmith) failed the pull request: ${lintSeen.filter((r) => lintOf(r.id).exit === 1).length} of ${lintSeen.length}.` : null,
  `Headcount failed the pull request: ${caughtHC} of ${faults.length}; named the planted cause: ${named} of ${faults.length}.`,
].filter(Boolean);
const speeds = [...new Set(results.map((r) => (r.speed ? `${r.speed.preMigrated ? 'pre-migrated image' : 'migrations on boot'}, ${r.speed.taskMode === 'sync' ? 'synchronous tasks' : 'task processor'}` : 'n/a')))];
const workers = [...new Set(results.map((r) => r.workers ?? 'n/a'))];
const machine = `${os.platform()} ${os.release()}, ${os.cpus().length} logical CPUs, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, shared with other workloads`;
const md = [
  lines.join('\n'),
  '',
  summary.join('\n'),
  '',
  `Produced by \`node faults/bench.mjs\` with synthetic tracer identities (\`hc-<run>-<n>\`) against a throwaway open-source Flagsmith 2.295.2 per case. Speed settings: ${speeds.join(' / ')}; Playwright workers: ${workers.join(' / ')}. Machine: ${machine}. Times are boot to verdict on that machine, not on a CI runner.`,
  '',
].join('\n');
writeFileSync(join(outRoot, 'results.md'), md);
writeFileSync(join(outRoot, 'results.json'), JSON.stringify(results, null, 1));
console.log(`\n${md}`);
