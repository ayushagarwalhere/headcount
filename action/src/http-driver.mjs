// The HTTP driver, for services without a browser front end.
//
// .headcount/journey.json describes one journey that Headcount repeats once per tracer against
// the running service (which reads FLAGSMITH_* from the environment like any other run):
//
// {
//   "start": "node server.mjs",                  optional: started by Headcount, stopped after
//   "ready": "http://127.0.0.1:8320/health",     polled until it answers 2xx
//   "steps": [
//     { "method": "GET",  "url": "http://127.0.0.1:8320/checkout-options?user={tracer}",
//       "arm": "$.variant" },                     JSON path in the response naming the arm
//     { "method": "POST", "url": "http://127.0.0.1:8320/orders",
//       "json": { "user": "{tracer}" }, "when": "n % 4 != 0",
//       "events": { "checkout_completed": 1 } }   what this step should have produced
//   ]
// }
//
// A step's `events` are journaled only when the step answers 2xx. `when` may use n (the tracer
// number) with %, ==, !=, <, >.

import { readFileSync, appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { HeadcountError } from './ui.mjs';

export function loadJourney(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new HeadcountError(`Cannot read the HTTP journey at ${path}: ${err.message}`, 'Write .headcount/journey.json or use the default test-command driver.');
  }
}

const fill = (v, tracer, n) =>
  typeof v === 'string'
    ? v.replaceAll('{tracer}', tracer).replaceAll('{n}', String(n))
    : Array.isArray(v)
      ? v.map((x) => fill(x, tracer, n))
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, tracer, n)]))
        : v;

function pick(obj, path) {
  if (!path) return undefined;
  return path
    .replace(/^\$\.?/, '')
    .split('.')
    .filter(Boolean)
    .reduce((o, k) => (o == null ? o : o[k]), obj);
}

/** Evaluate a tiny `when` expression such as "n % 4 != 0". */
export function when(expr, n) {
  if (!expr) return true;
  const m = /^\s*n\s*(?:%\s*(\d+))?\s*(==|!=|<|>)\s*(\d+)\s*$/.exec(expr);
  if (!m) throw new HeadcountError(`Unsupported "when" expression: ${expr}`);
  const left = m[1] ? n % Number(m[1]) : n;
  const right = Number(m[3]);
  return { '==': left === right, '!=': left !== right, '<': left < right, '>': left > right }[m[2]];
}

async function waitReady(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new HeadcountError(`The service never answered ${url}.`);
}

async function oneJourney(journey, tracer, n) {
  let arm = null;
  const events = {};
  for (const step of journey.steps) {
    if (!when(step.when, n)) continue;
    const res = await fetch(fill(step.url, tracer, n), {
      method: step.method ?? 'GET',
      headers: step.json ? { 'content-type': 'application/json' } : undefined,
      body: step.json ? JSON.stringify(fill(step.json, tracer, n)) : undefined,
    });
    const text = await res.text();
    if (!res.ok) break;
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    if (step.arm) arm = pick(body, step.arm) ?? arm;
    for (const [k, v] of Object.entries(step.events ?? {})) events[k] = (events[k] ?? 0) + v;
  }
  return { tracer, arm, events };
}

/** Start the service once for all rounds, in `cwd`. Returns stop(), called after the events settle. */
export async function startService(journey, env, { cwd } = {}) {
  if (!journey.start) return async () => {};
  // A leftover service on the same port would answer `ready` and take the journeys, with an old
  // build and the wrong keys.
  if (journey.ready && (await fetch(journey.ready).then((r) => r.ok, () => false))) {
    throw new HeadcountError(`Something already answers ${journey.ready} before the service was started.`, 'Stop the old process on that port, then run again.');
  }
  const child = spawn(journey.start, {
    // From the app's folder (--cwd), not wherever headcount itself was started.
    cwd,
    shell: true,
    env: { ...process.env, ...env },
    stdio: 'ignore',
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  if (journey.ready) await waitReady(journey.ready);
  return async () => {
    // SIGTERM lets a well-behaved service flush its SDK buffer, as it would on a deploy.
    if (process.platform === 'win32') {
      await new Promise((r) => spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', r).on('error', r));
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    // Give the service time to flush and exit, then wait until its port really stops answering
    // (a loaded machine can keep it up past a fixed sleep), at most 10 s.
    await new Promise((r) => setTimeout(r, 1500));
    if (journey.ready) {
      const until = Date.now() + 10_000;
      while (Date.now() < until && (await fetch(journey.ready).then(() => true, () => false))) await new Promise((r) => setTimeout(r, 250));
    }
  };
}

export async function runHttpJourneys({ journey, count, offset = 0, runId, journalPath, concurrency = 8 }) {
  const started = Date.now();
  {
    let next = 0;
    let failures = 0;
    const worker = async () => {
      while (next < count) {
        const i = next++;
        const n = offset + i + 1;
        const tracer = `hc-${runId}-${n}`;
        // Provisional first: if a later step throws after the exposure was recorded, the journey
        // counts as unfinished instead of making Flagsmith's count look too high.
        appendFileSync(journalPath, `${JSON.stringify({ tracer, arm: null, provisional: true })}\n`);
        try {
          appendFileSync(journalPath, `${JSON.stringify(await oneJourney(journey, tracer, n))}\n`);
        } catch {
          failures += 1;
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return { code: failures ? 1 : 0, ms: Date.now() - started };
  }
}
