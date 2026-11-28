// A shared lock so only one Flagsmith stack runs at a time on a machine with several projects.
// Set HEADCOUNT_LAB_LOCK to the lock file path; unset, the lock is a no-op.

import { writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function withLabLock(fn, { path = process.env.HEADCOUNT_LAB_LOCK, owner = 'headcount', pollMs = 120_000, log = console.log } = {}) {
  if (!path) return fn();
  for (;;) {
    try {
      writeFileSync(path, owner, { flag: 'wx' }); // atomic: fails if someone holds it
      break;
    } catch {
      const holder = existsSync(path) ? readFileSync(path, 'utf8').trim() : '?';
      log(`lab lock held by "${holder}"; checking again in ${Math.round(pollMs / 1000)} s`);
      await sleep(pollMs);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(path, { force: true });
  }
}
