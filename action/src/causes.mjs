// The cause finder.
//
// When a verdict row fails, name the cause from Flagsmith's own troubleshooting list
// (docs: experimentation/run-an-experiment, "Troubleshooting"):
//
//   - The environment has a connected warehouse.
//   - The user is identified.
//   - Every variation of the flag has a label (key).
//   - The identity is inside the experiment's rollout.
//   - Buffered events were sent before your application exited.
//   - Event names match your metrics exactly, including case.
//   - Event timestamps are within the accepted window; a batch over 2 MiB is rejected whole.
//
// Evidence comes from the throwaway instance (its event names, its flag's variations, its
// audience segment, the accepted/rejected counts it answered to each batch) and from the
// recording proxy. Each cause then gets the file and line where the diff touches the name or
// call involved.

import { findInDiff } from './diff.mjs';

export const CAUSES = {
  warehouse: 'The environment has no connected warehouse',
  'batch-size': 'An event batch is over 2 MiB',
  timestamp: 'Event timestamps are outside the accepted window',
  unidentified: 'The user is not identified',
  'identified-late': 'The user is identified after the flag lookup',
  'unkeyed-variation': 'A variation has no key',
  'outside-rollout': 'The identity is outside the rollout or the audience',
  'not-flushed': 'Events were still buffered when the app exited',
  'event-name': 'The event name does not match the metric exactly',
};

const EXPOSURE = '$flag_exposure';

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

export function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

/** The sent event name most likely meant to be `expected`, or null. */
export function closestEventName(expected, candidates) {
  const pool = candidates.filter((c) => c && c !== expected && c !== EXPOSURE);
  const sameNorm = pool.find((c) => norm(c) === norm(expected));
  if (sameNorm) return sameNorm;
  let best = null;
  let bestD = Infinity;
  for (const c of pool) {
    const d = editDistance(norm(c), norm(expected));
    if (d < bestD) {
      best = c;
      bestD = d;
    }
  }
  // Close in spelling only: an unrelated event (page_view) is never offered as "the" rename.
  const limit = Math.max(2, Math.floor(norm(expected).length / 3));
  return bestD <= limit ? best : null;
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Trait keys a segment's rules read, walking nested rules. */
export function segmentTraitKeys(segment) {
  const keys = new Set();
  const walk = (rules) => {
    for (const r of rules ?? []) {
      for (const c of r.conditions ?? []) {
        if (c.property) keys.add(c.property);
      }
      walk(r.rules);
    }
  };
  walk(segment?.rules);
  return [...keys];
}

/**
 * Find causes.
 * evidence = {
 *   spec, verdict,
 *   records,          proxy records { lookups, batches, other }
 *   facts,            Map tracer -> facts (proxy.tracerFacts)
 *   journal,          [{ tracer, arm, events: { name: n } }]
 *   instance: { eventNames: [] | null, variations: [{ key, value }], segments: [{ name, rules }] },
 *   diff,             parsed diff lines
 *   tracerPrefix,
 * }
 * Returns [{ id, title, because, location: { file, line, text } | null, arms: [labels] | 'all' }]
 */
export function findCauses(evidence) {
  const { spec, verdict, records, facts, journal, instance, diff = [], tracerPrefix } = evidence;
  const failing = verdict.rows.filter((r) => r.status === 'fail');
  if (!failing.length) return [];

  const feature = spec.feature.name;
  const metricEvents = (spec.metrics ?? []).map((m) => m.event);
  const causes = [];
  const add = (id, because, needles, opts) => {
    const location = needles ? findInDiff(diff, needles, opts) : null;
    causes.push({
      id,
      title: CAUSES[id],
      because,
      location: location ? { file: location.file, line: location.line, text: location.text.trim(), kind: location.kind } : null,
    });
  };

  const batches = records?.batches ?? [];
  const allEvents = batches.flatMap((b) => b.events.map((e) => ({ ...e, status: b.status })));

  // Warehouse: Flagsmith answers 404 when the environment stores no events.
  const notStored = batches.filter((b) => b.status === 404);
  if (notStored.length) {
    add('warehouse', `Flagsmith answered 404 to ${plural(notStored.length, 'event batch', 'event batches')}: the environment stores no events.`);
  }

  // Batch over 2 MiB: rejected whole with 413.
  const tooLarge = batches.filter((b) => b.status === 413);
  if (tooLarge.length) {
    const largest = Math.max(...tooLarge.map((b) => b.bytes));
    const lost = tooLarge.reduce((n, b) => n + b.events.length, 0);
    add(
      'batch-size',
      `Flagsmith rejected ${plural(tooLarge.length, 'batch', 'batches')} whole with 413 (largest ${(largest / 1048576).toFixed(2)} MiB, limit 2 MiB), losing ${plural(lost, 'event')}.`,
      [/metadata|value\s*:|JSON\.stringify|dataURL|toDataURL|base64/],
      { kinds: ['add'] },
    );
  }

  // Timestamps: Flagsmith lists each rejected event with its error.
  const tsRejected = [];
  for (const b of batches) {
    for (const r of b.rejected ?? []) {
      if (/timestamp/i.test(r.error)) tsRejected.push({ error: r.error, event: b.events[r.index] });
    }
  }
  if (tsRejected.length) {
    const sample = tsRejected[0];
    // Describe the unit, not the value: a 10-digit number is seconds where milliseconds (13
    // digits) are expected. Recorded fixtures keep only the digit count ("digits:10").
    const ts = sample.event?.timestamp;
    const digits = typeof ts === 'number' ? String(Math.trunc(Math.abs(ts))).length : Number(/^digits:(\d+)$/.exec(String(ts))?.[1] ?? 0);
    const unit = digits && digits <= 10 ? ' (the timestamps sent have 10 digits or fewer: seconds, where Flagsmith expects milliseconds)' : '';
    add(
      'timestamp',
      `Flagsmith rejected ${plural(tsRejected.length, 'event')} with "${sample.error}"${unit}.`,
      [/timestamp/i],
      { kinds: ['add'] },
    );
  }

  // Unidentified: metric events or exposures sent with no identifier.
  const anonymous = allEvents.filter((e) => e.event && !e.identifier);
  if (anonymous.length) {
    const names = [...new Set(anonymous.map((e) => e.event))].join(', ');
    add(
      'unidentified',
      `${plural(anonymous.length, 'event')} (${names}) reached Flagsmith with no identifier, so none can join an exposure.`,
      // Where the identity is dropped (logout, reset) or the event is sent without one.
      [/\b(logout|reset)\s*\(/, /trackEvent\s*\(/, /identifier/],
      { kinds: ['add', 'del'] },
    );
  }

  // Unkeyed variation: read straight from the instance's flag.
  const unkeyed = (instance?.variations ?? []).filter((v) => v.key == null || v.key === '');
  if (unkeyed.length) {
    add(
      'unkeyed-variation',
      `${feature} has ${plural(unkeyed.length, 'variation')} with no key on the instance (value ${unkeyed.map((v) => JSON.stringify(v.value)).join(', ')}); Flagsmith attributes exposures by key.`,
      [/"key"\s*:/],
      { kinds: ['add', 'del'] },
    );
  }

  // Tracer-level facts from the proxy, for journeys the tests finished only: an unfinished one
  // (a flaky test, an upstream 502) is not evidence of anything. `lookups` counts 2xx answers.
  const finished = (journal ?? []).filter((j) => !j.provisional);
  const armOf = new Map(finished.map((j) => [j.tracer, j.arm]));
  const tracerFacts = [...(facts?.values() ?? [])].filter((f) => armOf.has(f.id));
  const lookedUp = tracerFacts.filter((f) => f.lookups > 0);
  const notEnrolled = lookedUp.filter((f) => !f.inExperiment);
  if (lookedUp.length && notEnrolled.length) {
    const sentTraits = new Set(notEnrolled.flatMap((f) => Object.keys(f.traits ?? {})));
    const needed = (instance?.segments ?? []).flatMap(segmentTraitKeys);
    const missing = needed.filter((k) => !sentTraits.has(k));
    const extra = [...sentTraits].filter((k) => !needed.includes(k));
    let detail = '';
    if (missing.length) {
      const segName = instance.segments.map((s) => s.name).join(', ');
      detail = ` The audience segment ${segName} reads trait ${missing.join(', ')}; the app sent ${extra.length ? extra.join(', ') : 'no matching trait'}.`;
    }
    add(
      'outside-rollout',
      `${notEnrolled.length} of ${lookedUp.length} tracers were served ${feature} but not enrolled (in_experiment false), so the SDK recorded no exposure.${detail}`,
      [...extra, ...missing].length ? [...extra, ...missing] : [/identify\s*\(/],
      { kinds: ['add', 'del'] },
    );
  }

  // Local evaluation: a server SDK with a server-side key evaluates from the environment document,
  // so the proxy sees no identity lookups and cannot read enrolment. Tracers that converted under
  // their own identity but sent no exposure were evaluated outside the experiment (the server SDK
  // takes the identity as an argument, so "identified late" does not apply).
  const envDocReads = (records?.other ?? []).filter((o) => /\/api\/v1\/environment-document\/?$/.test(o.path) && o.status >= 200 && o.status < 300).length;
  if (!lookedUp.length && envDocReads && !unkeyed.length) {
    const outside = tracerFacts.filter((f) => f.exposuresSent === 0 && metricEvents.some((ev) => (f.wire?.[ev]?.rows ?? 0) > 0));
    if (outside.length) {
      const needed = [...new Set((instance?.segments ?? []).flatMap(segmentTraitKeys))];
      add(
        'outside-rollout',
        `${outside.length} tracers sent ${metricEvents.join(', ')} under their own identity but no exposure. The app evaluates flags locally (it read the environment document ${plural(envDocReads, 'time')} and made no identity lookups), so the SDK found them outside the experiment's rollout or audience${needed.length ? `; the audience reads trait ${needed.join(', ')}, so check the value the app passes for it` : ''}.`,
        needed.length ? [...needed, /traits?\b/] : [/getExperimentFlag\s*\(/],
        { kinds: ['add', 'del'] },
      );
    }
  }

  // Identified after the flag lookup: tracers that converted (their metric event reached
  // Flagsmith under their identity) but sent no exposure, although they were enrolled and served
  // a keyed variant once identified (an unkeyed variant records no exposure by design).
  // Exposures from other identities alone are not this cause: other specs in a suite produce them.
  const convertedNoExposure = tracerFacts.filter(
    (f) => f.exposuresSent === 0 && metricEvents.some((ev) => (f.wire?.[ev]?.rows ?? 0) > 0),
  );
  const enrolledNoExposure = convertedNoExposure.filter((f) => f.inExperiment && f.servedVariants.size > 0);
  if (enrolledNoExposure.length) {
    const envReads = (records?.other ?? []).filter((o) => /\/api\/v1\/flags\/?$/.test(o.path)).length;
    const foreign = allEvents.filter(
      (e) => e.event === EXPOSURE && e.feature === feature && e.identifier && tracerPrefix && !e.identifier.startsWith(tracerPrefix),
    ).length;
    const why =
      `${enrolledNoExposure.length} enrolled tracers sent ${metricEvents.join(', ')} but no exposure` +
      (envReads ? `; the app read flags without an identity ${plural(envReads, 'time')} before identifying` : '') +
      (foreign ? `; ${plural(foreign, 'exposure')} came from identities that are not the tracers` : '') +
      '.';
    add('identified-late', why, [/getExperimentFlag\s*\(/, /identify\s*\(/], { kinds: ['add', 'del'] });
  }

  // Not flushed, per event: a finished journey journaled event E, the proxy saw no E from that
  // tracer at all, and no batch was refused (refusals are their own causes).
  const rejectedAny = tooLarge.length || tsRejected.length || notStored.length;
  const anonymousNames = new Set(anonymous.map((e) => e.event));
  const lost = new Map();
  for (const j of finished) {
    const f = facts?.get(j.tracer);
    if (f && f.lookups === 0) continue; // never reached Flagsmith at all: not evidence of buffering
    for (const [name, raw] of Object.entries(j.events ?? {})) {
      const count = typeof raw === 'number' ? raw : Number(raw?.count ?? 1);
      if (!(count > 0) || anonymousNames.has(name)) continue;
      if ((f?.eventsSent?.[name] ?? 0) === 0 && !Object.keys(f?.eventsSent ?? {}).some((n) => closestEventName(name, [n]))) {
        lost.set(name, (lost.get(name) ?? 0) + 1);
      }
    }
  }
  const journeysWith = (name) => finished.filter((j) => Number((typeof j.events?.[name] === 'object' ? j.events[name].count ?? 1 : j.events?.[name]) ?? 0) > 0).length;
  if (lost.size && !rejectedAny) {
    const parts = [...lost].map(([name, n]) => `${n} of ${journeysWith(name)} journeys that fired ${name}`);
    add(
      'not-flushed',
      `${parts.join(', ')} finished, yet no such event from them reached Flagsmith: it was still buffered when the page or process ended.`,
      [/flushEvents|\.close\s*\(|flushInterval/],
      { kinds: ['del', 'add'] },
    );
  }

  // Event name, per failing arm: the metric's event never arrived from that arm's tracers, a
  // similarly spelled one did. Catches a rename in one arm only (the PayPal handler) as well as
  // a rename everywhere.
  const failingArmLabels = [...new Set(failing.filter((r) => r.id === 'conversions').map((r) => r.arm))];
  const named = new Set();
  for (const metric of spec.metrics ?? []) {
    for (const armLabel of failingArmLabels) {
      const armKey = verdict.perArm[armLabel]?.arm?.key;
      const sentNames = new Set(
        tracerFacts.filter((f) => armOf.get(f.id) === armKey).flatMap((f) => Object.keys(f.eventsSent)),
      );
      if (!sentNames.size || sentNames.has(metric.event)) continue;
      const sentName = closestEventName(metric.event, [...sentNames]);
      if (!sentName || named.has(`${metric.event}>${sentName}`)) continue;
      named.add(`${metric.event}>${sentName}`);
      const where = failingArmLabels.length < verdict.arms.length ? ` in ${armLabel === 'control' ? 'control' : `variation ${armLabel}`}` : '';
      add('event-name', `Metric expects ${metric.event}, app sends ${sentName}${where}.`, [sentName], { kinds: ['add'] });
    }
  }
  // The same check against the instance's own list of received names, when no arm view applies.
  if (!named.size) {
    const instanceNames = instance?.eventNames ?? [...new Set(allEvents.map((e) => e.event))];
    for (const metric of spec.metrics ?? []) {
      if (instanceNames.includes(metric.event)) continue;
      const sentName = closestEventName(metric.event, instanceNames);
      if (sentName) add('event-name', `Metric expects ${metric.event}, app sends ${sentName}.`, [sentName], { kinds: ['add'] });
    }
  }

  return causes;
}

/** The single most specific cause for a failing arm's line. */
export function primaryCause(causes) {
  const order = [
    'warehouse',
    'unkeyed-variation',
    'batch-size',
    'timestamp',
    'event-name',
    'unidentified',
    'identified-late',
    'outside-rollout',
    'not-flushed',
  ];
  return [...causes].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))[0] ?? null;
}
