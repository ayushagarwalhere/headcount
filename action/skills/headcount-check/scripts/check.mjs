#!/usr/bin/env node
// Agent-side wrapper around the Headcount CLI. Zero dependencies, Node 20+.
//
//   node scripts/check.mjs lint   [lint options]            static pre-check, no Docker
//   node scripts/check.mjs run    --test-command "<cmd>" [run options] [--dry-run] [--replace-stack]
//   node scripts/check.mjs result <run dir>                 summarise a finished run's result.json
//
// It calls `headcount lint --json` / `headcount run --json`, then prints one short block per
// finding or failing check with the fix to try, so an agent reads a few lines instead of the full
// report. Exit codes are Headcount's own: 0 pass, 1 fail, 2 could not run (or could not check).
//
// Options of its own (everything else is passed to the CLI unchanged):
//   --headcount <file>   path to Headcount's bin/headcount.mjs (or set HEADCOUNT_BIN)
//   --dry-run            run mode: print the command, run nothing
//   --replace-stack      run mode: go ahead although a stack with the same compose project is up
//                        (Headcount removes it before booting; only when the person said so)
// HEADCOUNT_CHECK_DOCKER names the docker binary for the pre-flight probe (default "docker").

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));

// What each `headcount lint` finding means for the fix. `ask`: stop and ask the person.
export const LINT_FIX = {
  'metric-event-not-sent': {
    fix: "Send the metric's exact event name at the conversion point (use the app's shared constant). If lint names a near miss, change that string; if the call was removed, restore it. Retiring the metric is a change to the experiment in Flagsmith: ask.",
  },
  'event-near-miss': {
    fix: 'Replace the near-miss string with the exact metric event (same case and separators). On a branch, every branch must send the metric event; a second event for another dashboard goes in addition, never instead.',
  },
  'identify-after-read': {
    fix: 'Move `await identify(id, traits)` above the experiment flag read, on every path that reaches the read (usually sign-in or app start).',
  },
  'never-identified': {
    fix: 'Browser SDK: `await flagsmith.identify(userId, traits)` before the flag is read. Server SDK: read the flag for the identity (getIdentityFlags(identifier, traits), or getExperimentFlag with the identity argument).',
  },
  'conditional-identify': {
    fix: 'Warning. If the guarded path can reach the experiment flag, identify on that path too. A guard for consent or a legal rule is not yours to remove: ask.',
    ask: 'when the condition is consent, privacy or legal',
  },
  'reset-before-event': {
    fix: 'Track and flush first, then drop the identity: `trackEvent(...)`, `await flushEvents()`, then `logout()` / `reset()`.',
  },
  'no-flush': {
    fix: 'Browser: `await flagsmith.flushEvents()` right after the trackEvent / exposure and before any navigation, or flush on pagehide. Server SDK: `await flagsmith.close()` before the process exits. Error when nothing flushes anywhere, warning when a flush exists elsewhere.',
  },
  'timestamp-seconds': {
    fix: 'Send milliseconds: `timestamp: Date.now()`, not `Math.floor(Date.now() / 1000)` (Flagsmith rejects each seconds-timestamp event).',
  },
  'large-payload': {
    fix: 'Do not put images, data URLs or base64 in event metadata; send an id, URL or size instead. A batch over 2 MiB is rejected whole (413).',
  },
  'unkeyed-variation': {
    fix: '.headcount/experiment.json is an export of the live experiment: a variation with no key there means the live variation has none either. The fix is in Flagsmith (recreate the variation with a key), then `headcount export`. Never hand-edit the key in.',
    ask: 'always (needs a change in Flagsmith and an admin credential)',
  },
  'split-unknown-key': {
    fix: "The split names a key no variation has. The export and the live flag disagree, or the file was edited by hand. Do not edit the split to make lint pass.",
    ask: 'always (experiment.json must come from `headcount export`)',
  },
  'trait-not-set': {
    fix: 'Set the exact trait key the audience segment reads in the identify traits (lint names it, e.g. `country`). If the rename is wanted, the segment in Flagsmith must change first: ask.',
  },
  'flag-never-read': {
    fix: 'Warning. Read the experiment flag by a literal or a shared constant so lint can see it. If the read was removed on purpose, the experiment loses its exposures: ask.',
    ask: 'when the read was removed on purpose',
  },
};

// What each `headcount run` cause id means for the fix.
export const CAUSE_FIX = {
  warehouse: {
    fix: 'Flagsmith answered 404 to event batches: the throwaway environment stores no events. Not an app bug; report it with summary.md.',
    ask: 'always',
  },
  'batch-size': { fix: 'Same fix as lint `large-payload`: no images or base64 in event metadata; keep each batch under 2 MiB.' },
  timestamp: { fix: 'Same fix as lint `timestamp-seconds`: milliseconds since the epoch (`Date.now()`), from a server clock where you can.' },
  unidentified: {
    fix: 'Events reached Flagsmith with no identifier. Look at the location: a logout()/reset() before trackEvent (move it after the flush), or a server post missing `identifier`.',
  },
  'identified-late': { fix: 'Same fix as lint `identify-after-read`: identify before the experiment flag is read.' },
  'unkeyed-variation': {
    fix: 'A variation on the seeded flag has no key, straight from .headcount/experiment.json. Fix the variation in Flagsmith, re-export.',
    ask: 'always',
  },
  'outside-rollout': {
    fix: 'Tracers were served the flag but not enrolled: the identify traits do not match the audience segment (the cause names the trait). Same fix as lint `trait-not-set`.',
  },
  'not-flushed': { fix: 'Same fix as lint `no-flush`: flush after the event, before the page or process ends.' },
  'event-name': { fix: 'Same fix as lint `event-near-miss`: send the exact metric event name; the cause names the arm when only one arm is wrong.' },
};

// Failing verdict rows that can come with no cause.
export const ROW_FIX = {
  coverage: { fix: "The tests' journal() lines name no metric event, so no conversion was checked. Add the event to journal({ events: { <event>: 1 } }) where the journey fires it." },
  quarantine: { fix: 'An identity was served more than one variation. Each tracer must be its own user (fresh browser context, sign in as tracer(t).id).', ask: 'if the tests already do that' },
  exposures: { fix: 'An arm was served but its exposures were not counted. Read the cause; with none named, attach summary.md and ask.', ask: 'when no cause is named' },
  results: { fix: 'An arm is missing from Flagsmith\'s results table. Read the cause; with none named, attach summary.md and ask.', ask: 'when no cause is named' },
  conversions: { fix: 'Conversions the tests fired were not counted (or counted twice). Read the cause; with none named, attach summary.md and ask.', ask: 'when no cause is named' },
};

// ---- locating the CLI ---------------------------------------------------------------------

export function findHeadcount({ flag, env = process.env, cwd = process.cwd() } = {}) {
  const tried = [];
  const ok = (p) => {
    if (!p) return null;
    const abs = resolve(cwd, p);
    tried.push(abs);
    return existsSync(abs) ? abs : null;
  };
  let hit = ok(flag) ?? ok(env.HEADCOUNT_BIN);
  if (flag && !hit) return { bin: null, tried };
  for (let dir = resolve(cwd); !hit; dir = dirname(dir)) {
    hit = ok(join(dir, 'node_modules', 'headcount-ci', 'bin', 'headcount.mjs')) ?? ok(join(dir, 'node_modules', 'headcount-ci', 'action', 'bin', 'headcount.mjs'));
    if (dirname(dir) === dir) break;
  }
  // The skill shipped inside the Headcount repository (skills/ next to bin/, or next to action/).
  hit ??= ok(join(HERE, '..', '..', '..', 'bin', 'headcount.mjs')) ?? ok(join(HERE, '..', '..', '..', 'action', 'bin', 'headcount.mjs'));
  return { bin: hit, tried };
}

// ---- formatting ---------------------------------------------------------------------------

const where = (l) => (l ? `${l.file}:${l.line}` : '');

export function formatLint(json, code) {
  const out = [];
  for (const f of json.findings ?? []) {
    const hint = LINT_FIX[f.rule];
    out.push(`${f.level.toUpperCase()} ${f.rule}${f.cause ? ` [cause ${f.cause}]` : ''} ${where(f.location)}`.trimEnd());
    out.push(`  ${f.message}`);
    if (f.change) out.push(`  in this change: ${where(f.change)} (${f.change.kind === 'del' ? 'removed' : 'added'}) ${String(f.change.text ?? '').trim()}`);
    out.push(`  fix: ${hint ? hint.fix : 'unknown finding id; read the message and ask.'}`);
    if (hint?.ask) out.push(`  ask the person: ${hint.ask}`);
  }
  const s = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  out.push(`lint: ${s(json.errors, 'error')}, ${s(json.warnings, 'warning')} (${json.files} files, ${json.ms} ms), exit ${code}.`);
  if (json.unmatchedEvents?.length) out.push(`sent but no metric counts them: ${json.unmatchedEvents.join(', ')}`);
  if (json.dynamicEvents?.length) out.push(`${json.dynamicEvents.length} trackEvent call(s) with a computed name lint cannot read; only the run can check them.`);
  out.push('Lint is a first opinion. Only `run` (exit 0) is a green check.');
  return out.join('\n');
}

const secs = (ms) => (typeof ms === 'number' ? `${(ms / 1000).toFixed(1)} s` : '?');

export function formatResult(r, { dir, code } = {}) {
  const out = [];
  const exit = code ?? (r.passed ? 0 : 1);
  out.push(`${r.passed ? 'PASS' : 'FAIL'} (exit ${exit})  run ${r.run}, ${r.tracers ?? '?'} tracers${r.unfinished ? ` (${r.unfinished} unfinished)` : ''}, boot to verdict ${secs(r.timing?.total)}`);
  const failing = (r.rows ?? []).filter((x) => x.status === 'fail');
  for (const row of failing) {
    out.push(`failing: ${row.id} ${row.arm}${row.metric ? ` ${row.metric}` : ''}: ${row.text}`);
  }
  for (const cz of r.causes ?? []) {
    const hint = CAUSE_FIX[cz.id];
    out.push(`cause ${cz.id}: ${cz.because}${cz.location ? ` at ${where(cz.location)} (${cz.location.kind === 'del' ? 'removed' : 'added'} line) ${cz.location.text}` : ''}`);
    out.push(`  fix: ${hint ? hint.fix : 'unknown cause id; attach summary.md and ask.'}`);
    if (hint?.ask) out.push(`  ask the person: ${hint.ask}`);
  }
  if (failing.length && !(r.causes ?? []).length) {
    for (const id of [...new Set(failing.map((x) => x.id))]) {
      const hint = ROW_FIX[id];
      out.push(`${id}: ${hint ? hint.fix : 'no fix known for this check.'}`);
      if (hint?.ask) out.push(`  ask the person: ${hint.ask}`);
    }
    out.push('No cause was named: do not guess a fix. Show the person summary.md and ask.');
  }
  for (const n of r.notes ?? []) out.push(`note: ${n}`);
  if (dir) out.push(`files: ${join(dir, 'summary.md')} (the PR comment), ${join(dir, 'result.json')}, ${join(dir, 'report.html')}`);
  return out.join('\n');
}

// ---- modes --------------------------------------------------------------------------------

function take(args, name, hasValue) {
  const i = args.indexOf(name);
  if (i < 0) return hasValue ? undefined : false;
  const v = hasValue ? args[i + 1] : true;
  args.splice(i, hasValue ? 2 : 1);
  return v;
}

const valueOf = (args, name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function cli(args) {
  const { bin, tried } = findHeadcount({ flag: take(args, '--headcount', true), cwd: valueOf(args, '--cwd') ?? process.cwd() });
  if (!bin) {
    console.error(`check: Headcount CLI not found (looked at ${tried.join(', ') || 'nothing'}).`);
    console.error('next: set HEADCOUNT_BIN to the path of bin/headcount.mjs, or ask the person to add it: npm i -D github:ayushagarwalhere/headcount');
    console.error('Do not run `npx headcount`: the npm package named headcount is someone else\'s.');
    return null;
  }
  return bin;
}

function lintMode(args) {
  const bin = cli(args);
  if (!bin) return 2;
  const r = spawnSync(process.execPath, [bin, 'lint', '--json', '--no-color', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 2 || !r.stdout.trim()) {
    process.stderr.write(r.stderr);
    console.log(`lint could not run (exit ${r.status ?? 2}). Read the "next:" line above.`);
    return 2;
  }
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    process.stdout.write(r.stdout);
    return r.status ?? 2;
  }
  console.log(formatLint(json, r.status));
  return r.status;
}

function readResult(dir) {
  const p = join(dir, 'result.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

function resultMode(args) {
  const dir = args.find((a) => !a.startsWith('--'));
  if (!dir) {
    console.error('check: usage: node scripts/check.mjs result <run dir>');
    return 2;
  }
  const r = readResult(resolve(dir));
  if (!r) {
    console.log(`No result.json in ${resolve(dir)}: the run did not reach a verdict. Open report.html there if it exists.`);
    return 2;
  }
  console.log(formatResult(r, { dir: resolve(dir) }));
  return r.passed ? 0 : 1;
}

function docker(args) {
  const bin = process.env.HEADCOUNT_CHECK_DOCKER || 'docker';
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 30_000 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || r.error?.message || '' };
}

async function runMode(args) {
  const dry = take(args, '--dry-run', false);
  const replace = take(args, '--replace-stack', false);
  const bin = cli(args);
  if (!bin) return 2;
  if (!args.includes('--test-command') && valueOf(args, '--driver') !== 'http') {
    console.error('check: run needs --test-command "<the e2e command the Headcount workflow uses>" (or --driver http).');
    console.error('next: look for `test-command:` in .github/workflows/*.yml; if there is none, the tests are not set up as tracers yet: ask the person.');
    return 2;
  }
  const outDir = valueOf(args, '--out-dir') ?? join(tmpdir(), 'headcount-check', randomBytes(3).toString('hex'));
  if (!args.includes('--out-dir')) args.push('--out-dir', outDir);
  const argv = [bin, 'run', '--json', '--no-color', ...args];
  if (dry) {
    console.log([process.execPath, ...argv].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '));
    return 0;
  }
  const probe = docker(['info', '--format', '{{.ServerVersion}}']);
  if (!probe.ok) {
    console.log(`Docker is not available (${probe.err.split('\n')[0] || 'docker info failed'}). The full check cannot run here.`);
    console.log('Do not report the experiment as checked. Tell the person: lint result, and that `headcount run` needs Docker (or runs in CI).');
    return 2;
  }
  const project = process.env.HEADCOUNT_COMPOSE_PROJECT ?? 'headcount';
  const up = docker(['ps', '-q', '--filter', `label=com.docker.compose.project=${project}`]);
  if (up.ok && up.out && !replace) {
    console.log(`A stack with compose project "${project}" is already running. Headcount removes it before booting, and it may be someone else's run.`);
    console.log(`Ask the person. To run beside it: HEADCOUNT_COMPOSE_PROJECT=<other name> and --port <free port> (the proxy takes port+1). If it is a leftover of yours, add --replace-stack.`);
    return 2;
  }
  mkdirSync(outDir, { recursive: true });
  // Progress goes to stderr (shown); --json keeps the long terminal report off stdout, and
  // result.json in the out dir carries more than that JSON does.
  const child = spawn(process.execPath, argv, { stdio: ['ignore', 'ignore', 'inherit'] });
  const code = await new Promise((res) => child.on('close', (c) => res(c ?? 2)));
  const r = readResult(outDir);
  if (code === 2 || !r) {
    console.log(`Headcount could not run (exit ${code}). This is not a verdict. Read the "headcount:" and "next:" lines above${existsSync(join(outDir, 'report.html')) ? `; ${join(outDir, 'report.html')} has the same message` : ''}.`);
    return 2;
  }
  console.log(formatResult(r, { dir: outDir, code }));
  return code;
}

export async function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === 'lint') return lintMode(rest);
  if (mode === 'run') return runMode(rest);
  if (mode === 'result') return resultMode(rest);
  console.log('usage: node scripts/check.mjs lint [lint options] | run --test-command "<cmd>" [run options] [--dry-run] | result <run dir>');
  return mode === '--help' || mode === '-h' ? 0 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
