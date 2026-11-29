// `headcount mutate` on this sample app, once per driver, holding the lab lock for each run.
//
//   node faults/mutate-live.mjs [--driver tests|http|both] [--only op,op] [--workers 2]
//
// Writes .run/mutate/<driver>/ (mutate.json, mutate.md, each mutant's patch and run folder) and
// .run/mutate/<driver>.log. Everything under .run/ stays out of git.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { withLabLock } from './lab-lock.mjs';

const { values } = parseArgs({
  options: {
    driver: { type: 'string', default: 'both' },
    only: { type: 'string' },
    workers: { type: 'string', default: '2' },
    port: { type: 'string', default: '8300' },
    headcount: { type: 'string' },
  },
});

const app = fileURLToPath(new URL('..', import.meta.url));
const headcountBin = resolve(values.headcount ?? join(app, '..', 'action', 'bin', 'headcount.mjs'));
const outRoot = join(app, '.run', 'mutate');
mkdirSync(outRoot, { recursive: true });

const drivers = values.driver === 'both' ? ['tests', 'http'] : [values.driver];
for (const driver of drivers) {
  const outDir = join(outRoot, driver);
  const driverArgs = driver === 'http' ? ['--driver', 'http'] : ['--test-command', 'npx playwright test'];
  const args = [headcountBin, 'mutate', '--cwd', app, ...driverArgs, '--workers', values.workers, '--port', values.port, '--out-dir', outDir, '--no-color'];
  if (values.only) args.push('--only', values.only);
  console.log(`\n=== headcount mutate, driver ${driver}`);
  const started = Date.now();
  // One Flagsmith stack at a time on a shared machine: hold the lab lock for the run.
  const r = await withLabLock(() => spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }), { owner: `headcount mutate (${driver})` });
  const wallMs = Date.now() - started;
  writeFileSync(join(outRoot, `${driver}.log`), `${r.stdout}\n${r.stderr}\nexit ${r.status}, wall ${wallMs} ms, finished ${new Date().toISOString()}\n`);
  console.log(r.stdout);
  console.log(`exit ${r.status}; wall clock ${Math.round(wallMs / 1000)} s; log in .run/mutate/${driver}.log`);
}
