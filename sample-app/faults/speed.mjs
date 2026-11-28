// Boot-to-verdict time on the unchanged app, with and without Headcount's speed controls.
//
//   with:    pre-migrated database image (`headcount prepare`) + synchronous task processing
//   without: fresh database (runs Flagsmith's migrations) + the stock separate task processor
//
// The third control, the workflow's `paths:` filter, skips the job entirely on pull requests that
// touch no app, test or experiment file; it has no run time to measure here.
//
//   node faults/speed.mjs [--workers 3] [--only with|without]
// Writes .run/speed/results.md and results.json (git-ignored; regenerate by re-running).

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { withLabLock } from './lab-lock.mjs';

const { values } = parseArgs({ options: { workers: { type: 'string', default: '3' }, only: { type: 'string' } } });
const app = fileURLToPath(new URL('..', import.meta.url));
const bin = resolve(app, '..', 'action', 'bin', 'headcount.mjs');
const out = join(app, '.run', 'speed');
mkdirSync(out, { recursive: true });

const modes = [
  { id: 'with', label: 'With speed controls (pre-migrated image, synchronous tasks)', args: [] },
  { id: 'without', label: 'Without (migrations on boot, separate task processor)', args: ['--no-premigrated', '--task-mode', 'processor'] },
].filter((m) => !values.only || m.id === values.only);

const fmt = (ms) => (ms == null ? 'n/a' : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')} s`);
const rows = [];
// One lock for both runs, so another project cannot boot a stack between them.
await withLabLock(async () => {
for (const m of modes) {
  const dir = join(out, m.id);
  rmSync(dir, { recursive: true, force: true });
  console.log(`=== ${m.label}`);
  const r = spawnSync(process.execPath, [bin, 'run', '--cwd', app, '--test-command', 'npx playwright test', '--workers', values.workers, '--out-dir', dir, '--no-color', ...m.args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  writeFileSync(join(out, `${m.id}.log`), `${r.stdout}\n${r.stderr}`);
  const res = existsSync(join(dir, 'result.json')) ? JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) : null;
  rows.push({ ...m, exit: r.status, timing: res?.timing ?? null, tracers: res?.tracers ?? null });
  console.log(`exit ${r.status}; ${res ? `boot ${fmt(res.timing.boot)}, refresh ${fmt(res.timing.refresh)}, total ${fmt(res.timing.total)}` : 'no result'}`);
}
});

const md = [
  '| Configuration | Verdict | Boot | Seed | Tracer journeys | Refresh | Boot to verdict |',
  '|---|---|--:|--:|--:|--:|--:|',
  ...rows.map(
    (r) =>
      `| ${r.label} | ${r.exit === 0 ? 'pass' : r.exit === 1 ? 'fail' : `error ${r.exit}`} | ${fmt(r.timing?.boot)} | ${fmt(r.timing?.seed)} | ${fmt(r.timing?.drive)} (${r.tracers ?? 'n/a'}) | ${fmt(r.timing?.refresh)} | ${fmt(r.timing?.total)} |`,
  ),
  '',
  'Produced by `node faults/speed.mjs` on the unchanged sample app (synthetic tracer identities).',
  '',
].join('\n');
writeFileSync(join(out, 'results.md'), md);
writeFileSync(join(out, 'results.json'), JSON.stringify(rows, null, 1));
console.log(`\n${md}`);
