// Impact in users: what a red check would cost in real traffic.
//
// Input: weekly traffic, the number of users a week who reach the code that reads the
// experiment's flag in production and match its audience segment (when it has one).
//
// For each failing arm:
//   share          = committed rollout percentage x that arm's split (from the experiment file,
//                    not the 100% rollout the throwaway instance runs with)
//   fraction lost  = (expected - counted) / expected for the failing check, from the tracer run
//   users per week = weekly traffic x share x fraction lost; per day = per week / 7
//
// Nothing else goes in: no tracer conversion rates (they are synthetic), no money, no time to
// detect. Numbers are rounded only when printed.
//
// Works on a live run's `result` ({ spec, verdict: { passed, rows } }) and on a recorded
// result.json ({ passed, rows }) with the experiment.json saved beside it.

import { CONTROL } from './verdict.mjs';

/**
 * Parse the weekly-traffic input. Empty means "no line". Accepts "4000", "4,000", "4_000".
 * Returns { value } or { value: null, error } or { value: null } when empty.
 */
export function parseWeeklyTraffic(raw) {
  if (raw == null) return { value: null };
  const s = String(raw).trim();
  if (!s) return { value: null };
  const cleaned = s.replace(/[,_\s]/g, '');
  const n = /^\d+(\.\d+)?$/.test(cleaned) ? Number(cleaned) : NaN;
  if (!Number.isFinite(n) || n <= 0) {
    return { value: null, error: `weekly-traffic "${s}" is not a positive number of users a week, so the impact line is left out.` };
  }
  return { value: n };
}

/** Each arm's share of the users who reach the flag, from the committed rollout and split. */
export function armShareOfTraffic(spec) {
  const rollout = spec.experiment?.rollout ?? {};
  const rolloutPct = rollout.rollout_percentage == null ? 100 : Number(rollout.rollout_percentage);
  const split = rollout.split ?? {};
  const out = {};
  let allocated = 0;
  for (const v of spec.feature?.variations ?? []) {
    const label = v.key ?? `(variation with no key, value ${JSON.stringify(v.value)})`;
    const pct = v.key == null ? 0 : Number(split[v.key] ?? 0);
    out[label] = { rolloutPct, splitPct: pct, share: (rolloutPct / 100) * (pct / 100) };
    allocated += pct;
  }
  const controlPct = Math.max(0, 100 - allocated);
  out[CONTROL] = { rolloutPct, splitPct: controlPct, share: (rolloutPct / 100) * (controlPct / 100) };
  return out;
}

function lossOf(row) {
  if (row.id === 'results') return { kind: 'results', expected: null, counted: null, fraction: 1 };
  const { expected, counted } = row;
  if (!(typeof expected === 'number' && expected > 0 && typeof counted === 'number')) return null;
  if (counted >= expected) return null; // over-counting (an app that fires twice) is not a loss
  return { kind: row.id, expected, counted, fraction: (expected - counted) / expected, metric: row.metric ?? null };
}

/** The loss that describes the arm best: exposures first, then results, then the worst metric. */
function armLoss(rows) {
  const fails = rows.filter((r) => r.status === 'fail');
  const exp = fails.find((r) => r.id === 'exposures');
  if (exp) {
    const l = lossOf(exp);
    if (l) return l;
  }
  if (fails.some((r) => r.id === 'results')) return lossOf({ id: 'results' });
  const conv = fails
    .filter((r) => r.id === 'conversions')
    .map(lossOf)
    .filter(Boolean)
    .sort((a, b) => b.fraction - a.fraction);
  return conv[0] ?? null;
}

/** Plain rounding for display: whole numbers under 1,000, three significant figures above. */
export function about(n) {
  if (n < 1) return 'less than 1';
  const r = n < 1000 ? Math.round(n) : Number(n.toPrecision(3));
  return r.toLocaleString('en-US');
}

const pctText = (p) => `${Number.isInteger(p) ? p : Number(p.toFixed(2))}%`;

function what(loss, aggregation) {
  if (loss.kind === 'exposures') return 'whom Flagsmith would not count in that arm at all';
  if (loss.kind === 'results') return "missing from Flagsmith's results";
  const noun = aggregation === 'count' ? 'events' : aggregation === 'sum' ? 'values' : 'conversions';
  return `whose ${loss.metric} ${noun} Flagsmith would not count`;
}

function measured(loss) {
  if (loss.kind === 'results') return 'the arm is missing from the results in the tracer run';
  const noun = loss.kind === 'exposures' ? 'exposures' : loss.metric;
  return `${fmt(loss.counted)} of ${fmt(loss.expected)} ${noun} counted in the tracer run`;
}

const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/**
 * Impact lines for a run. Returns { lines: [{ arm, kind, perWeek, perDay, line }], footnote,
 * note }. `note` is set when the input was given but not usable; there are no lines then.
 */
export function impactLines({ spec, passed, rows, weeklyTraffic }) {
  const parsed = parseWeeklyTraffic(weeklyTraffic);
  if (parsed.error) return { lines: [], footnote: null, note: parsed.error };
  if (parsed.value == null || passed || !spec || !rows?.length) return { lines: [], footnote: null, note: null };
  const traffic = parsed.value;
  const shares = armShareOfTraffic(spec);
  const audience = spec.experiment?.rollout?.audience?.segments ?? [];
  const aggregation = Object.fromEntries((spec.metrics ?? []).map((m) => [m.name, m.aggregation]));
  const flag = spec.feature?.name ?? 'the flag';
  const who = audience.length
    ? `users a week who reach the ${flag} flag and match the ${audience.join(' or ')} audience`
    : `users a week who reach the ${flag} flag`;

  const armOrder = [...new Set(rows.filter((r) => r.status === 'fail' && r.arm !== 'all').map((r) => r.arm))];
  const lines = [];
  for (const arm of armOrder) {
    const s = shares[arm];
    const armRows = rows.filter((r) => r.arm === arm);
    const tracersSent = armRows.find((r) => r.id === 'exposures')?.expected;
    const name = arm === CONTROL ? 'control' : arm;
    if (!s || !(s.share > 0)) {
      lines.push({ arm, kind: null, perWeek: null, perDay: null, line: `${name}: the committed rollout and split give this arm no share of traffic, so Headcount cannot size the loss in users.` });
      continue;
    }
    if (tracersSent === 0) {
      lines.push({ arm, kind: null, perWeek: null, perDay: null, line: `${name}: no tracer reached this arm, so Headcount has no measured loss to size in users.` });
      continue;
    }
    const loss = armLoss(armRows);
    if (!loss) continue;
    const perWeek = traffic * s.share * loss.fraction;
    const perDay = perWeek / 7;
    const line =
      `At ${about(traffic)} ${who}, this PR would leave about ${about(perWeek)} ${name} users a week (about ${about(perDay)} a day) ${what(loss, aggregation[loss.metric])}` +
      ` (${pctText(s.rolloutPct)} rollout x ${pctText(s.splitPct)} split x ${measured(loss)}).`;
    lines.push({ arm, kind: loss.kind, share: s.share, fraction: loss.fraction, perWeek, perDay, line });
  }
  const footnote = lines.length
    ? `Weekly traffic is the number given to Headcount. Rollout and split are the committed experiment's, not the 100% the throwaway instance used. The share lost is the tracer run's, assumed to hold for real users in that arm. ${audience.length ? 'Headcount cannot know what fraction of real users match the audience, so the traffic number must count only users who do. ' : ''}Tracer conversion rates are synthetic and are not used.`
    : null;
  return { lines, footnote, note: null };
}

/** Impact for a live run's result object. */
export function impactFor(result, weeklyTraffic) {
  return impactLines({ spec: result.spec, passed: result.verdict?.passed ?? result.passed, rows: result.verdict?.rows ?? result.rows, weeklyTraffic });
}
