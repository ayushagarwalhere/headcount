// "Flagsmith says": the experiment's own state, read back from the throwaway Flagsmith and
// printed next to Headcount's verdict, so the oracle is visible on its own terms.
//
// Every value comes from a response Headcount already holds after the refresh:
//   status, rollout   GET .../experiments/{id}/            (run.mjs keeps it as result.experiment)
//   exposures         GET .../experiments/{id}/exposures/  (timeseries new_identities, summed)
//   n, sum, inference GET .../experiments/{id}/results/    (per metric, per variant)
// The rate is sum / n, the same division Flagsmith's dashboard shows. Flagsmith returns no
// "winner" field; per treatment it returns an inference object (lift, chance_to_win) or null
// when the arm is below its identity or conversion floor, which its dashboard shows as
// "Collecting data". Nothing is computed beyond the rate, and a missing value stays missing.

import { armsOf, exposuresByVariant, metricVariants, CONTROL } from './verdict.mjs';

const pctOf = (x) => (x == null ? null : `${(x * 100).toFixed(1)}%`);
const signed = (x) => (x == null ? null : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);
const percentLabel = (p) => `${Number(p)}%`;
const num = (x) => (Number.isInteger(x) ? String(x) : Number(x).toFixed(2));

/** Rollout Headcount gave this instance, from its own note, when the experiment response was not recorded. */
function seededRolloutFromNotes(notes) {
  for (const n of notes ?? []) {
    const m = /Rollout raised from ([\d.]+)% to ([\d.]+)% on the throwaway instance/.exec(n);
    if (m) return Number(m[2]);
  }
  return null;
}

/** Variant keys in the order a person reads them: control, the spec's keyed variations, then any other key Flagsmith returned. */
function variantKeys(spec, payloadKeys) {
  const keys = [];
  for (const a of armsOf(spec ?? {})) if (a.key != null && a.key !== '' && !keys.includes(a.key)) keys.push(a.key);
  for (const k of payloadKeys) if (!keys.includes(k)) keys.push(k);
  return keys;
}

// Flagsmith files a variation with no key under the empty string.
const labelOf = (key) => (key === '' ? '(variation with no key)' : key);

/**
 * input: a run result (run.mjs, or resultFromRunDir / resultFromFixture in report/render.mjs),
 * or the recorded flagsmith-responses.json plus { spec, experiment, dashboardStatus, notes }.
 * Returns { status, rollout, rolloutSource, committedRollout, variants, sentence }.
 */
export function flagsmithState(input = {}) {
  const spec = input.spec ?? null;
  const experiment = input.experiment ?? null;
  const metrics = input.metrics ?? [];
  const exposuresPayload = input.exposures?.payload ?? null;
  const resultsPayload = input.results?.payload ?? null;

  const status = experiment?.status ?? input.dashboardStatus ?? null;
  let rollout = experiment?.experiment_rollout?.rollout_percentage ?? null;
  let rolloutSource = rollout == null ? null : 'api';
  if (rollout == null) {
    rollout = seededRolloutFromNotes(input.notes);
    rolloutSource = rollout == null ? null : 'seeded';
  }
  const committed = spec?.experiment?.rollout?.rollout_percentage;
  const committedRollout = committed == null ? null : Number(committed);

  const exposed = exposuresPayload ? exposuresByVariant(exposuresPayload) : {};
  const primary = metrics[0] ?? null;
  const payloadKeys = new Set(Object.keys(exposed));
  for (const m of metrics) for (const k of Object.keys(metricVariants(resultsPayload, m.id) ?? {})) payloadKeys.add(k);
  const keys = variantKeys(spec, [...payloadKeys]);

  const variants = keys.map((key) => {
    const perMetric = metrics.map((m) => {
      const stats = metricVariants(resultsPayload, m.id)?.[key] ?? null;
      const block = (resultsPayload?.metrics ?? []).find((x) => x.metric_id === m.id) ?? null;
      const hasInference = block?.inference && Object.prototype.hasOwnProperty.call(block.inference, key);
      const inf = hasInference ? block.inference[key] : undefined;
      return {
        metric: m.name,
        aggregation: m.aggregation,
        identities: stats?.n ?? null,
        value: stats ? stats.sum : null,
        rate: stats && stats.n ? stats.sum / stats.n : null,
        // 'baseline' for control, 'returned' when Flagsmith sent lift and chance_to_win,
        // 'null' when it sent null (dashboard: "Collecting data"), null when no key was sent.
        inference: key === CONTROL ? 'baseline' : inf ? 'returned' : inf === null ? 'null' : null,
        chanceToWin: inf?.chance_to_win ?? null,
        lift: inf?.lift ?? null,
      };
    });
    const first = perMetric[0] ?? null;
    return {
      key,
      exposures: exposuresPayload ? exposed[key] ?? 0 : null,
      metric: first?.metric ?? null,
      identities: first?.identities ?? null,
      conversions: first?.value ?? null,
      rate: first?.rate ?? null,
      inference: first?.inference ?? null,
      chanceToWin: first?.chanceToWin ?? null,
      lift: first?.lift ?? null,
      metrics: perMetric,
    };
  });

  const state = { status, rollout, rolloutSource, committedRollout, variants };
  state.sentence = sentenceFor(state, primary, { hasExposures: !!exposuresPayload, hasResults: !!resultsPayload });
  return state;
}

function rolloutPart({ rollout, committedRollout }) {
  if (rollout == null) return committedRollout == null ? null : `rollout ${percentLabel(committedRollout)} in your committed experiment`;
  if (committedRollout == null) return `rollout ${percentLabel(rollout)} on this CI instance`;
  if (Number(rollout) === committedRollout) return `rollout ${percentLabel(rollout)}, as in your committed experiment`;
  return `rollout ${percentLabel(rollout)} on this CI instance (${percentLabel(committedRollout)} in your committed experiment)`;
}

function variantPart(v, primary, hasResults) {
  const bits = [v.exposures == null ? null : `${v.exposures} exposures`];
  if (hasResults && primary) {
    if (v.identities == null) bits.push('not in the results');
    else if (primary.aggregation === 'occurrence') bits.push(`${num(v.conversions)} converted (${pctOf(v.rate)})`);
    else bits.push(`${primary.aggregation} ${num(v.conversions)} over ${v.identities} identities (mean ${num(v.rate)})`);
    if (v.inference === 'returned') {
      const extra = [v.chanceToWin == null ? null : `chance to win ${pctOf(v.chanceToWin)}`, v.lift == null ? null : `lift ${signed(v.lift)}`].filter(Boolean);
      if (extra.length) bits.push(extra.join(', '));
    } else if (v.inference === 'null') bits.push('no chance to win yet (inference null)');
  }
  return `${labelOf(v.key)} ${bits.filter(Boolean).join(', ')}`;
}

function sentenceFor(state, primary, { hasExposures, hasResults }) {
  const head = [state.status ?? 'status not in this record', rolloutPart(state)].filter(Boolean).join(', ');
  let body;
  if (!hasExposures && !hasResults) body = 'No exposures or results payload returned';
  else {
    const arms = state.variants.map((v) => variantPart(v, primary, hasResults)).join('; ');
    body = `${hasResults && primary ? `${primary.name}: ` : ''}${arms}${hasResults ? '' : '; no results payload returned'}`;
  }
  return `Flagsmith says: ${head}. ${body}.`;
}
