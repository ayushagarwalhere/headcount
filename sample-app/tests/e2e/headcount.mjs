// The Headcount tracer protocol. Copy this file into your own e2e folder.
//
// Headcount runs your test command with:
//   HEADCOUNT_RUN      a short run id; tracer n signs in as `hc-<run>-<n>`
//   HEADCOUNT_TRACERS  how many tracers to run
//   HEADCOUNT_JOURNAL  a file to append one JSON line per journey step
//   HEADCOUNT_OFFSET   tracer numbers already used by an earlier round (top-up rounds)
// Without them (a normal test run) the same tests run once with an ordinary user.
//
// Declare one test per tracer with tracers(), not with Playwright's repeatEach: Playwright gives
// every repeatEach index its own worker process and browser, so repeatEach pays a Node start and
// a Chromium launch per tracer. Separate tests share each worker's browser and still get a fresh
// browser context (cookies, storage) each, so every tracer is still its own shopper.
//
// Call progress() as the journey goes and journal() when it is done. A journey that dies part way
// (a flaky test, a timeout) is left provisional, and Headcount accepts it either way instead of
// failing your pull request over a test flake.

import { appendFileSync } from 'node:fs';

export const headcount = Boolean(process.env.HEADCOUNT_RUN);

/** The 1-based tracer numbers this run drives: OFFSET+1 .. OFFSET+TRACERS, or [1] outside Headcount. */
export function tracers(env = process.env) {
  const count = env.HEADCOUNT_RUN ? Math.max(0, Math.floor(Number(env.HEADCOUNT_TRACERS ?? 1)) || 0) : 1;
  const offset = env.HEADCOUNT_RUN ? Math.max(0, Math.floor(Number(env.HEADCOUNT_OFFSET ?? 0)) || 0) : 0;
  return Array.from({ length: count }, (_, i) => offset + i + 1);
}

/**
 * The identity tracer n signs in as. Also accepts a Playwright testInfo (the repeatEach style),
 * so older copies of this file keep working.
 */
export function tracer(n, env = process.env) {
  if (typeof n !== 'number') n = Number(env.HEADCOUNT_OFFSET ?? 0) + (n?.repeatEachIndex ?? 0) + 1;
  return { n, id: env.HEADCOUNT_RUN ? `hc-${env.HEADCOUNT_RUN}-${n}` : `shopper-${n}` };
}

function write(entry) {
  if (!process.env.HEADCOUNT_JOURNAL) return;
  appendFileSync(process.env.HEADCOUNT_JOURNAL, `${JSON.stringify(entry)}\n`);
}

/** The journey has started (arm still unknown) or has seen its arm. */
export function progress(entry) {
  write({ arm: null, ...entry, provisional: true });
}

/** The journey finished: the arm the page showed and the events it should have produced. */
export function journal(entry) {
  write({ events: {}, ...entry });
}
