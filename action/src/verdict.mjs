// The verdict engine.
//
// Inputs:
//   spec      the committed experiment (.headcount/experiment.json), for arm names and metrics
//   sent      what the tracer driver sent, per arm (from the tests' journal and the proxy)
//   flagsmith what the throwaway Flagsmith returned from
//               GET .../experiments/{id}/exposures/  -> { exposures: { payload, ... } }
//               GET .../experiments/{id}/results/    -> { results:   { payload, ... } }
//
// Every pass or fail below compares a number Flagsmith returned against a number the driver
// sent. Nothing is computed that Flagsmith already computes; the engine only reads its payloads.
//
// Payload shapes (Flagsmith api/experimentation/dataclasses.py, stored with dataclasses.asdict):
//   exposures.payload = { excluded_identities, timeseries: { granularity, points: [{ bucket,
//                         new_identities: { <variant key>: n } }] } }
//   results.payload   = { srm_p_value, metrics: [{ metric_id, variants: { <key>: { n, sum,
//                         sum_squares } }, inference: {...}, conversions_timeseries }],
//                         exposures_timeseries }

export const CONTROL = 'control';
export const SRM_UPSTREAM_NOTE =
  'Flagsmith returns srm_p_value as null for experiments created through the experiments API, because the rollout resets the allocations the check reads (upstream Flagsmith/flagsmith#8798), so this row is informational.';

/** Arms of the experiment as Flagsmith labels them: control plus each variation's key. */
export function armsOf(spec) {
  const variations = spec.feature?.variations ?? [];
  return [
    { key: CONTROL, label: CONTROL, unkeyed: false },
    ...variations.map((v) => ({
      key: v.key ?? null,
      label: v.key ?? `(variation with no key, value ${JSON.stringify(v.value)})`,
      unkeyed: v.key == null || v.key === '',
    })),
  ];
}

/** Flagsmith's exposures payload reduced to per-variant identity counts. */
export function exposuresByVariant(exposuresPayload) {
  const counts = {};
  const points = exposuresPayload?.timeseries?.points ?? [];
  for (const point of points) {
    for (const [variant, n] of Object.entries(point.new_identities ?? {})) {
      counts[variant] = (counts[variant] ?? 0) + n;
    }
  }
  return counts;
}

/** The metric stats Flagsmith returned for one metric id: { <variant>: { n, sum } }. */
export function metricVariants(resultsPayload, metricId) {
  const m = (resultsPayload?.metrics ?? []).find((x) => x.metric_id === metricId);
  return m ? m.variants ?? {} : null;
}

function conversionNoun(aggregation) {
  switch (aggregation) {
    case 'occurrence':
      return 'conversions';
    case 'count':
      return 'events';
    case 'sum':
      return 'total value';
    default:
      return 'value';
  }
}

/** What the driver sent that this metric should count, for one arm. */
export function expectedForMetric(metric, armSent) {
  const perEvent = armSent?.events?.[metric.event] ?? { identities: 0, count: 0, sum: 0 };
  switch (metric.aggregation) {
    case 'occurrence':
      return perEvent.identities;
    case 'count':
      return perEvent.count;
    case 'sum':
      return perEvent.sum;
    default:
      return null; // mean: the per-identity average is reported, not asserted
  }
}

const near = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * Run the four assertions, plus the sample-ratio check when Flagsmith returns srm_p_value.
 * `flagsmith.srmPatched` (the run booted with the srm patch) only changes the null row's text.
 * Returns
 *   { passed, rows: [...], arms: [...], perArm: {...}, srm: {...} }
 * Each row: { id, arm, metric?, status: 'pass'|'fail'|'info', expected, counted, text }
 */
export function judge({ spec, sent, flagsmith }) {
  const arms = armsOf(spec);
  const metrics = (flagsmith.metrics ?? []).length ? flagsmith.metrics : spec.metrics ?? [];
  const exposuresPayload = flagsmith.exposures?.payload ?? null;
  const resultsPayload = flagsmith.results?.payload ?? null;
  const exposed = exposuresByVariant(exposuresPayload);
  const rows = [];
  const perArm = {};

  const declared = new Set(sent.declared ?? Object.values(sent.perArm).flatMap((a) => Object.keys(a.events ?? {})));
  const others = sent.others?.byVariant ?? {};

  for (const arm of arms) {
    const armSent = sent.perArm[arm.key ?? ''] ?? { tracers: 0, unfinished: sent.unfinishedAnyArm ?? 0, events: {} };
    const unfinished = armSent.unfinished ?? 0;
    const otherHere = arm.key == null ? 0 : others[arm.key] ?? 0;
    const counted = arm.key == null ? 0 : exposed[arm.key] ?? 0;
    perArm[arm.label] = { arm, sent: armSent, exposures: counted, others: otherHere, metrics: {} };
    const extras = [];
    if (unfinished) extras.push(`up to ${unfinished} from unfinished journeys`);
    if (otherHere) extras.push(`${otherHere} from identities that are not tracers`);
    const extra = extras.length ? ` (plus ${extras.join(' and ')})` : '';

    // 1. Every arm has exposures, and Flagsmith counted the tracers the SDK served that arm.
    //    Journeys whose test died part way may or may not have been counted, and identities that
    //    are not tracers (other specs, a fixed e2e user) are counted too, so both widen the
    //    accepted range upward only.
    const ok1 = armSent.tracers > 0 && counted >= armSent.tracers && counted <= armSent.tracers + unfinished + otherHere;
    rows.push({
      id: 'exposures',
      arm: arm.label,
      status: ok1 ? 'pass' : 'fail',
      expected: armSent.tracers,
      counted,
      text:
        armSent.tracers === 0
          ? `no tracer was served ${arm.label}, so the arm cannot be checked`
          : `${counted} of ${armSent.tracers} tracer exposures counted${extra}`,
    });

    // 2. Every arm appears in Flagsmith's results table.
    let ok2;
    let text2;
    if (!resultsPayload) {
      ok2 = false;
      text2 = 'Flagsmith returned no results for the experiment';
    } else if (!metrics.length) {
      ok2 = false;
      text2 = 'the experiment has no metrics attached';
    } else {
      const missing = metrics.filter((m) => !((metricVariants(resultsPayload, m.id) ?? {})[arm.key]?.n > 0));
      ok2 = arm.key != null && missing.length === 0;
      text2 = ok2
        ? `in the results table with ${metricVariants(resultsPayload, metrics[0].id)[arm.key].n} identities`
        : `missing from the results table${missing.length < metrics.length ? ` for ${missing.map((m) => m.name).join(', ')}` : ''}`;
    }
    rows.push({ id: 'results', arm: arm.label, status: ok2 ? 'pass' : 'fail', text: text2 });

    // 3. The conversions the tests fired show up in Flagsmith's metric value for that arm.
    for (const metric of metrics) {
      const expected = expectedForMetric(metric, armSent);
      const stats = metricVariants(resultsPayload, metric.id)?.[arm.key] ?? null;
      const countedSum = stats ? stats.sum : 0;
      perArm[arm.label].metrics[metric.name] = { expected, counted: countedSum, n: stats?.n ?? 0 };
      if (expected == null) {
        rows.push({
          id: 'conversions',
          arm: arm.label,
          metric: metric.name,
          status: 'info',
          counted: stats ? stats.sum / Math.max(1, stats.n) : null,
          text: `${metric.aggregation} metric: Flagsmith reports the per-identity mean, which is not asserted`,
        });
        continue;
      }
      const noun = conversionNoun(metric.aggregation);

      // A metric no journey journaled (a guardrail such as refund_requested that the happy path
      // never fires) is reported, not asserted. Journal `{ event: 0 }` to assert it stays at 0.
      if (!declared.has(metric.event)) {
        rows.push({
          id: 'conversions',
          arm: arm.label,
          metric: metric.name,
          event: metric.event,
          status: 'info',
          counted: countedSum,
          text: `not exercised by these tests; Flagsmith counted ${fmt(countedSum)} ${noun} for ${metric.event}`,
        });
        continue;
      }

      // Bounds. Occurrence counts distinct identities, so it is exact up to unfinished journeys.
      // Count and Sum add up rows: the upper bound is the rows Flagsmith accepted for this arm's
      // tracers (an SDK retry can store a row twice), seen by the proxy. Without a proxy view
      // (an old fixture), only a shortfall fails.
      const wire = armSent.wire?.[metric.event] ?? null;
      let upper;
      let doubleFired = false;
      if (metric.aggregation === 'occurrence') upper = expected + unfinished;
      else if (wire) {
        const firedDistinct = metric.aggregation === 'count' ? wire.distinctFinished : wire.distinctSumFinished;
        doubleFired = firedDistinct > expected + 1e-9;
        upper = (metric.aggregation === 'count' ? wire.rows : wire.sum) + (unfinished && metric.aggregation === 'sum' ? Infinity : 0);
      } else upper = Infinity;
      upper += otherHere && metric.aggregation !== 'occurrence' ? Infinity : otherHere;

      let ok3;
      let text3;
      if (expected === 0) {
        ok3 = countedSum <= Math.max(0, upper - expected) + 1e-9 && !doubleFired;
        text3 = `the tests fired no ${metric.event} in this arm; Flagsmith counted ${fmt(countedSum)}`;
      } else {
        ok3 = !doubleFired && countedSum + 1e-9 >= expected && countedSum <= upper + 1e-9;
        text3 = doubleFired
          ? `the app sent ${fmt(metric.aggregation === 'count' ? wire.distinctFinished : wire.distinctSumFinished)} ${noun} for ${metric.event} where the tests fired ${fmt(expected)}`
          : `${fmt(countedSum)} of ${fmt(expected)} ${noun} counted for ${metric.event}${extra}`;
      }
      rows.push({
        id: 'conversions',
        arm: arm.label,
        metric: metric.name,
        event: metric.event,
        status: ok3 ? 'pass' : 'fail',
        expected,
        counted: countedSum,
        text: text3,
      });
    }
  }

  // The journeys have to exercise at least one metric, or the conversions check means nothing.
  const exercised = metrics.filter((m) => declared.has(m.event));
  if (metrics.length && !exercised.length) {
    rows.push({
      id: 'coverage',
      arm: 'all',
      status: 'fail',
      text: `no journey journaled an event for any metric (${metrics.map((m) => m.event).join(', ')}), so no conversion can be checked`,
    });
  }
  if (sent.others?.identities?.length) {
    const ids = sent.others.identities;
    rows.push({
      id: 'other-identities',
      arm: 'all',
      status: 'info',
      counted: ids.length,
      text: `${ids.length} exposed ${ids.length === 1 ? 'identity is' : 'identities are'} not tracers (${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ', ...' : ''}); allowed for in the exposure counts`,
    });
  }

  // 4. No tracer identity is quarantined (served more than one variation).
  const quarantined = exposuresPayload ? exposuresPayload.excluded_identities ?? 0 : null;
  rows.push({
    id: 'quarantine',
    arm: 'all',
    status: quarantined === 0 ? 'pass' : 'fail',
    counted: quarantined,
    text:
      quarantined == null
        ? 'Flagsmith returned no exposures, so quarantine cannot be read'
        : `${quarantined} quarantined ${quarantined === 1 ? 'identity' : 'identities'}`,
  });

  // 5. Sample ratio, from Flagsmith's own srm_p_value. Asserted only when Flagsmith returns a
  //    number (the srm patch, or a release with the upstream fix); a null stays informational.
  rows.push(sampleRatioRow(resultsPayload, { spec, arms, exposed, patched: Boolean(flagsmith.srmPatched) }));
  const srm = resultsPayload ? resultsPayload.srm_p_value ?? null : null;

  const passed = rows.every((r) => r.status !== 'fail');
  return { passed, rows, arms, perArm, quarantined, srm, exposed };
}

function fmt(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/**
 * The sample-ratio threshold. Flagsmith's dashboard shows "Sample ratio mismatch detected" below
 * 0.001 (ExperimentMetricScorecard.tsx) and its docs call it "a one-in-a-thousand event or
 * rarer", so Headcount fails exactly where Flagsmith's own warning would appear. Tracers are
 * assigned by Flagsmith's identity hash and every run draws fresh identities (hc-<run>-<n>), so
 * on a correct app each run is an independent draw: the exact binomial chance of a false red at
 * a 50/50 split is 0.067% at 120 exposed identities and 0.10% at 158.
 */
export const SRM_ALPHA = 0.001;
/** Flagsmith computes srm_p_value only from this many exposed identities (constants.py). */
export const SRM_MIN_IDENTITIES = 100;
/** Tracers a run with the srm patch sends at least, so unfinished journeys rarely drop it below 100. */
export const SRM_TRACER_FLOOR = 120;

function fmtP(p) {
  if (p === 0) return '0';
  return p < 0.001 ? p.toExponential(1) : p.toPrecision(3);
}

/** The configured split as "50/50" style text, control first, from the committed experiment. */
function splitText(spec, arms) {
  const split = spec.experiment?.rollout?.split ?? {};
  let allocated = 0;
  const pct = {};
  for (const arm of arms) {
    if (arm.key === CONTROL) continue;
    const v = Number(split[arm.key ?? ''] ?? 0);
    pct[arm.label] = v;
    allocated += v;
  }
  pct[CONTROL] = Math.max(0, 100 - allocated);
  return arms.map((a) => `${fmt(pct[a.label] ?? 0)}`).join('/');
}

export function sampleRatioRow(resultsPayload, { spec, arms, exposed, patched = false }) {
  const srm = resultsPayload ? resultsPayload.srm_p_value ?? null : null;
  if (srm == null) {
    // Stock Flagsmith: always null for experiments created through the API. Unchanged text.
    let text = `srm_p_value is null. ${SRM_UPSTREAM_NOTE}`;
    if (patched && resultsPayload) {
      const total = Object.values(exposed).reduce((a, b) => a + b, 0);
      text = `srm_p_value is null: even with the srm patch Flagsmith computes it only from ${SRM_MIN_IDENTITIES} exposed identities and a keyed split (${total} exposed here), so this row is informational.`;
    }
    return { id: 'sample-ratio', arm: 'all', status: 'info', counted: null, text };
  }
  const counts = arms.map((a) => `${a.label} ${a.key == null ? 0 : exposed[a.key] ?? 0}`).join(', ');
  const ok = srm >= SRM_ALPHA;
  return {
    id: 'sample-ratio',
    arm: 'all',
    status: ok ? 'pass' : 'fail',
    counted: srm,
    expected: SRM_ALPHA,
    text: ok
      ? `srm_p_value = ${fmtP(srm)}: the arms split as configured (${counts} exposed, split ${splitText(spec, arms)}; fails below ${SRM_ALPHA})`
      : `srm_p_value = ${fmtP(srm)}, below ${SRM_ALPHA}: Flagsmith counted ${counts} exposed against a ${splitText(spec, arms)} split, so the arms did not split as configured. Flagsmith's docs name one-arm crashes, redirects that bypass bucketing and dropped events as the usual causes.`,
  };
}

/** One plain line per failing arm, as printed in the summary. Causes are appended by the caller. */
export function armHeadline(verdict, armLabel) {
  const a = verdict.perArm[armLabel];
  if (!a) return '';
  const name = armLabel === CONTROL ? 'control' : `variation ${armLabel}`;
  const parts = [`${a.exposures} ${a.exposures === 1 ? 'exposure' : 'exposures'} counted of ${a.sent.tracers} sent`];
  for (const [metricName, m] of Object.entries(a.metrics)) {
    if (m.expected == null) continue;
    parts.push(`${fmt(m.counted)} of ${fmt(m.expected)} ${metricName} counted`);
  }
  return `${name}: ${parts.join(', ')}.`;
}

export function failingArms(verdict) {
  const labels = new Set();
  for (const r of verdict.rows) if (r.status === 'fail' && r.arm !== 'all') labels.add(r.arm);
  return [...labels];
}
