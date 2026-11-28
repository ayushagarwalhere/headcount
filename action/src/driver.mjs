// The tracer driver.
//
// Playwright (or any test command): runs the app's own end-to-end tests with
//   HEADCOUNT_RUN, HEADCOUNT_TRACERS, HEADCOUNT_OFFSET, HEADCOUNT_JOURNAL
// plus the Flagsmith connection variables, so each repetition is one tracer identity
// `hc-<run>-<n>` going through the app's real SDK calls. The tests append one journal line per
// journey: { tracer, arm, events: { <event name>: count | { count, value } } }.
//
// HTTP (services): Headcount itself repeats a journey described in .headcount/journey.json
// against the running service; see http-driver.mjs.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, createWriteStream } from 'node:fs';
import { CONTROL } from './verdict.mjs';

/** Expected share of each arm among enrolled tracers. */
export function armShares(spec) {
  const split = spec.experiment?.rollout?.split ?? {};
  const shares = {};
  let allocated = 0;
  for (const v of spec.feature?.variations ?? []) {
    const key = v.key ?? `value:${v.value}`;
    const pct = Number(split[key] ?? 0);
    shares[key] = pct / 100;
    allocated += pct;
  }
  shares[CONTROL] = Math.max(0, 100 - allocated) / 100;
  return shares;
}

/**
 * Smallest tracer count for which every arm with a non-zero share reaches `minPerArm` at about
 * three standard deviations below its expected binomial count.
 */
export function tracersNeeded(spec, minPerArm = 60, z = 3) {
  const shares = Object.values(armShares(spec)).filter((p) => p > 0);
  const p = Math.min(...shares);
  if (!(p > 0)) return minPerArm;
  for (let n = minPerArm; n < 100_000; n += 1) {
    if (n * p - z * Math.sqrt(n * p * (1 - p)) >= minPerArm) return n;
  }
  return 100_000;
}

/** One entry per tracer: the last line wins (a finished journey replaces its provisional lines). */
export function dedupeJournal(entries) {
  return [...new Map(entries.filter((e) => e && e.tracer).map((e) => [e.tracer, e])).values()];
}

export function readJournal(path) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a half-written line from a killed worker is ignored
    }
  }
  return dedupeJournal(out);
}

/** A journal event value as { count, value }: `1`, `{ count, value }` and `0` are all allowed. */
export function normaliseEvent(raw) {
  if (typeof raw === 'number') return { count: raw, value: 0 };
  if (raw && typeof raw === 'object') return { count: Number(raw.count ?? 1), value: Number(raw.value ?? 0) };
  return { count: 0, value: 0 };
}

/**
 * Per-arm totals of what the tests sent, keyed by Flagsmith's variant key.
 *
 * A journey that never finished (its last journal line is provisional) may or may not have
 * reached Flagsmith. It is kept out of the totals and counted as `unfinished`: per arm when the
 * page had shown its arm, in `unfinishedAnyArm` when it died before that. The verdict accepts
 * Flagsmith's count anywhere between the finished total and finished plus unfinished.
 *
 * `declared` lists event names some finished journey journaled, including with a count of 0
 * (`events: { refund_requested: 0 }` says "this journey must not produce it").
 */
export function sentFromJournal(journal) {
  const perArm = {};
  const declared = new Set();
  let unfinishedAnyArm = 0;
  for (const j of journal) {
    if (j.provisional) {
      if (j.arm == null) unfinishedAnyArm += 1;
      else {
        perArm[j.arm] ??= { tracers: 0, unfinished: 0, events: {} };
        perArm[j.arm].unfinished += 1;
      }
      continue;
    }
    const arm = j.arm ?? CONTROL;
    perArm[arm] ??= { tracers: 0, unfinished: 0, events: {} };
    perArm[arm].tracers += 1;
    for (const [name, raw] of Object.entries(j.events ?? {})) {
      declared.add(name);
      const { count, value } = normaliseEvent(raw);
      const e = (perArm[arm].events[name] ??= { identities: 0, count: 0, sum: 0 });
      if (!(count > 0)) continue;
      e.identities += 1;
      e.count += count;
      e.sum += value;
    }
  }
  for (const a of Object.values(perArm)) a.unfinished += unfinishedAnyArm;
  return {
    perArm,
    declared: [...declared],
    tracers: journal.filter((j) => !j.provisional).length,
    unfinished: journal.filter((j) => j.provisional).length,
    unfinishedAnyArm,
  };
}

/**
 * A journey that finished in the test but whose every flag lookup failed upstream (a 502 on a
 * busy runner) may have been shown a fallback; whether Flagsmith counted it is unknown, so it is
 * treated as unfinished. Returns a new journal.
 */
export function markIndeterminate(journal, facts) {
  return journal.map((j) => {
    const f = facts?.get(j.tracer);
    if (!j.provisional && f && f.lookups === 0 && f.failedLookups > 0) return { ...j, provisional: true, indeterminate: true };
    return j;
  });
}

/**
 * What the verdict needs from the journal and the proxy together: per-arm totals from the
 * journal, plus, per arm and event, the rows Flagsmith accepted for that arm's tracers
 * (`rows`, `sum`) and the distinct events finished journeys actually fired
 * (`distinctFinished`, `distinctSumFinished`), and exposures from identities that are not tracers.
 */
export function buildSent(journal, facts, others) {
  const j2 = markIndeterminate(journal, facts);
  const sent = sentFromJournal(j2);
  if (facts) {
    for (const j of j2) {
      if (j.arm == null) continue;
      const f = facts.get(j.tracer);
      if (!f) continue;
      const arm = (sent.perArm[j.arm] ??= { tracers: 0, unfinished: 0, events: {} });
      arm.wire ??= {};
      for (const [event, w] of Object.entries(f.wire ?? {})) {
        const a = (arm.wire[event] ??= { rows: 0, sum: 0, distinctFinished: 0, distinctSumFinished: 0 });
        a.rows += w.rows;
        a.sum += w.sum;
        if (!j.provisional) {
          a.distinctFinished += w.distinct;
          a.distinctSumFinished += w.distinctSum;
        }
      }
    }
  }
  if (others) sent.others = others;
  sent.indeterminate = j2.filter((j) => j.indeterminate).length;
  return { sent, journal: j2 };
}

/** Journaled conversions per arm for an event (for the 5-conversions-per-arm floor). */
export function conversionCounts(journal, event) {
  const counts = {};
  for (const j of journal) {
    if (j.provisional) continue;
    if (normaliseEvent(j.events?.[event]).count > 0) counts[j.arm ?? CONTROL] = (counts[j.arm ?? CONTROL] ?? 0) + 1;
  }
  return counts;
}

/** Count finished tracers per arm from the journal. */
export function armCounts(journal) {
  const counts = {};
  for (const j of journal) {
    if (j.provisional) continue;
    counts[j.arm ?? CONTROL] = (counts[j.arm ?? CONTROL] ?? 0) + 1;
  }
  return counts;
}

/**
 * Run the test command once. Resolves { code, ms }.
 * Output goes to logPath; progress is reported by counting journal lines.
 */
export function runTestCommand({ command, cwd, env, logPath, journalPath, onProgress }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const log = createWriteStream(logPath, { flags: 'a' });
    const child = spawn(command, {
      cwd,
      env: { ...process.env, ...env },
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    const timer = setInterval(() => onProgress?.(readJournal(journalPath).filter((j) => !j.provisional).length), 3000);
    child.on('close', (code) => {
      clearInterval(timer);
      log.end();
      resolve({ code: code ?? 1, ms: Date.now() - started });
    });
  });
}

/** Wait until the proxy has seen no event batch for `quietMs`, or `maxMs` has passed. */
export async function settleEvents(proxy, { quietMs = 4000, maxMs = 30000 } = {}) {
  const started = Date.now();
  for (;;) {
    const last = proxy.lastEventBatchAt() ?? 0;
    const now = Date.now();
    if (now - Math.max(last, started) >= quietMs) return now - started;
    if (now - started >= maxMs) return now - started;
    await new Promise((r) => setTimeout(r, 250));
  }
}
