// The planted-fault benchmark for `headcount lint` (static, no Docker, no Flagsmith).
//
// For the unchanged app and for every patch in faults/, in a temporary copy: apply the patch
// (and prove it applied), then run `headcount lint` twice, once with the patch as the diff (as on
// a pull request) and once with no diff at all, and record whether lint flagged the fault, whether
// it named the planted cause, and how long it took.
// Writes .run/lint-bench/results.md and results.json (git-ignored; regenerate by re-running).
//
//   node faults/lint-bench.mjs [--only id,id] [--repeat 5] [--headcount ../action/bin/headcount.mjs]

import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import os, { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { FAULTS } from './faults.mjs';

const { values } = parseArgs({
  options: {
    only: { type: 'string' },
    repeat: { type: 'string', default: '5' },
    headcount: { type: 'string' },
  },
});

const app = fileURLToPath(new URL('..', import.meta.url));
const headcountBin = resolve(values.headcount ?? join(app, '..', 'action', 'bin', 'headcount.mjs'));
const outRoot = join(app, '.run', 'lint-bench');
rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });
const repeat = Math.max(1, Number(values.repeat));

const allCases = [{ id: 'unchanged', cause: null, title: 'No change (baseline)', baseline: true }, ...FAULTS];
const cases = allCases.filter((f) => !values.only || values.only.split(',').includes(f.id));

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

function copyApp(id) {
  // Outside the repository, so nothing touches the real working tree. Lint needs no node_modules.
  const dir = join(tmpdir(), `headcount-lint-bench-${id}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(app, dir, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.run|test-results|playwright-report)([\\/]|$)/.test(src.slice(app.length - 1)),
  });
  return dir;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

function lintOnce(dir, patch) {
  const args = [headcountBin, 'lint', '--cwd', dir, '--json', '--no-color'];
  if (patch) args.push('--diff-file', patch);
  const t = process.hrtime.bigint();
  const p = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const wallMs = Number(process.hrtime.bigint() - t) / 1e6;
  let json = null;
  try {
    json = JSON.parse(p.stdout);
  } catch {
    json = null;
  }
  return { exit: p.status, wallMs, json, stderr: p.stderr };
}

const results = [];
for (const fault of cases) {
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
  }

  const runs = Array.from({ length: repeat }, () => lintOnce(dir, patch));
  const noDiff = patch ? lintOnce(dir, null) : runs[0];
  const first = runs[0];
  if (!first.json) throw new Error(`lint gave no JSON for ${fault.id} (exit ${first.exit}): ${first.stderr}`);
  const findings = first.json.findings;
  const causeIds = [...new Set(findings.map((f) => f.cause).filter(Boolean))];
  const row = {
    id: fault.id,
    title: fault.title,
    expectedCause: fault.cause,
    exit: first.exit,
    errors: first.json.errors,
    warnings: first.json.warnings,
    flagged: findings.length > 0,
    failsPr: first.exit === 1,
    causes: causeIds,
    causeNamed: fault.cause ? causeIds.includes(fault.cause) : null,
    findings: findings.map((f) => ({ rule: f.rule, cause: f.cause, level: f.level, at: f.change ? `${f.change.file}:${f.change.line}` : f.location ? `${f.location.file}:${f.location.line}` : null, message: f.message })),
    noDiff: { exit: noDiff.exit, findings: noDiff.json?.findings.length ?? null, causeNamed: fault.cause ? (noDiff.json?.findings ?? []).some((f) => f.cause === fault.cause) : null },
    lintMs: median(runs.map((r) => r.json.ms)),
    wallMs: median(runs.map((r) => r.wallMs)),
    wallMaxMs: Math.max(...runs.map((r) => r.wallMs)),
    files: first.json.files,
    repeat,
  };
  results.push(row);
  console.log(`${fault.id}: exit ${row.exit}, ${row.errors} errors, ${row.warnings} warnings, causes [${causeIds.join(', ')}], lint ${row.lintMs.toFixed(0)} ms, process ${row.wallMs.toFixed(0)} ms`);
  rmSync(dir, { recursive: true, force: true });
}

// ---- table ----
const ms = (x) => `${Math.round(x)} ms`;
const verdict = (r) => (r.exit === 1 ? 'error (exit 1)' : r.flagged ? 'warning only (exit 0)' : 'clean (exit 0)');
const lines = [];
lines.push('| Planted pull request | Planted cause | Lint result | Causes lint named | Named the planted cause | Same without the diff | Lint time (median) | Process time (median) |');
lines.push('|---|---|---|---|---|---|--:|--:|');
for (const r of results) {
  const named = r.expectedCause == null ? 'n/a' : r.causeNamed ? 'yes' : 'no';
  const same = r.noDiff.exit === r.exit && r.noDiff.findings === r.findings.length ? 'yes' : `no (exit ${r.noDiff.exit}, ${r.noDiff.findings} findings)`;
  lines.push(`| ${r.title} | ${r.expectedCause ?? 'none'} | ${verdict(r)} | ${r.causes.join(', ') || 'none'} | ${named} | ${same} | ${ms(r.lintMs)} | ${ms(r.wallMs)} |`);
}
const faults = results.filter((r) => r.expectedCause);
const base = results.find((r) => r.id === 'unchanged');
const negative = results.find((r) => r.id === 'consent-gate-germany');
const summary = [
  `Planted faults with a cause from the list: ${faults.length}.`,
  `Lint flagged ${faults.filter((r) => r.flagged).length} of ${faults.length} (at error level, failing the lint step: ${faults.filter((r) => r.failsPr).length} of ${faults.length}); named the planted cause: ${faults.filter((r) => r.causeNamed).length} of ${faults.length}.`,
  base ? `Findings on the unchanged baseline (false positives): ${base.findings.length}.` : null,
  negative ? `Consent-gate case (the full run passes it, its tests never ship to DE): lint ${negative.flagged ? `${negative.errors ? 'errors' : 'warns'} (${negative.findings.map((f) => f.rule).join(', ')})` : 'is clean'}.` : null,
  `Slowest single lint process: ${ms(Math.max(...results.map((r) => r.wallMaxMs)))} (node start-up included), over ${results[0]?.files ?? 0} source files.`,
].filter(Boolean);
const machine = `${os.platform()} ${os.release()}, ${os.cpus().length} logical CPUs, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, shared with other workloads`;
const md = [
  lines.join('\n'),
  '',
  summary.join('\n'),
  '',
  `Produced by \`node faults/lint-bench.mjs\`: each patch applied to a scratch copy (verified), then \`headcount lint --diff-file <patch>\` ${repeat} times (median shown) and once with no diff. No Docker, no Flagsmith. Machine: ${machine}.`,
  '',
].join('\n');
writeFileSync(join(outRoot, 'results.md'), md);
writeFileSync(join(outRoot, 'results.json'), JSON.stringify({ summary, rows: results }, null, 1));
console.log(`\n${md}`);
