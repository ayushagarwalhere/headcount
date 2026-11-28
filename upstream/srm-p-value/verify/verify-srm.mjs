// End-to-end check of the srm_p_value fix against the pinned Flagsmith 2.295.2 image.
//
//   node verify-srm.mjs --patched      boot with compose/flagsmith.srm-patch.yml (patched file mounted)
//   node verify-srm.mjs                boot the stock image (expect null everywhere)
//   [--n 300] [--port 8300] [--out result.json]
//
// Three experiments in one environment, all created through the experiments API, each refreshed
// once (Flagsmith throttles a second refresh within 5 minutes):
//   A  split 30/70 (treatment/control), every identity Flagsmith assigns sends its exposure,
//      exactly as an SDK would: assignment comes from POST /api/v1/identities/
//   B  split 50/50, but 60% of the treatment exposures are dropped (a one-arm loss)
//   C  split 50/0/50 (a, b, control), the exposures as assigned plus 3 identities whose exposure
//      claims variant b, which the split gives no traffic
// For each, the chi-square p-value is computed here, independently, from the exposure counts
// Flagsmith returned and the configured split, and compared with Flagsmith's srm_p_value.
//
// Needs Docker. Take the shared lab lock first on the shared machine. Tears the stack down.

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { bootFlagsmith } from '../../../action/src/boot.mjs';
import { seedExperiment } from '../../../action/src/seed.mjs';
import { chiSquareP } from './chi2.mjs';

const { values } = parseArgs({ options: { patched: { type: 'boolean' }, n: { type: 'string' }, port: { type: 'string' }, out: { type: 'string' } } });
const N = Number(values.n ?? 300);
const port = Number(values.port ?? 8300);
const log = { step: console.log, detail: (s) => console.log(`  ${s}`), warn: console.warn, error: console.error };

// ---- driving Flagsmith like an SDK -----------------------------------------------------
async function evaluate(base, envKey, identifier) {
  const res = await fetch(`${base}/api/v1/identities/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Environment-Key': envKey },
    body: JSON.stringify({ identifier, traits: [] }),
  });
  if (!res.ok) throw new Error(`identities ${res.status}`);
  return res.json();
}
async function postEvents(base, envKey, events) {
  for (let i = 0; i < events.length; i += 100) {
    const res = await fetch(`${base}/api/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Environment-Key': envKey },
      body: JSON.stringify({ events: events.slice(i, i + 100) }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.rejected?.length) throw new Error(`events ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
}
const exposure = (feature, identifier, value, experimentId) => ({
  event: '$flag_exposure', feature_name: feature, identifier, value, metadata: { experiment_id: experimentId }, timestamp: Date.now(),
});

/** Create one more experiment in the seeded environment, the same way seed.mjs does. */
async function addExperiment(seeded, { feature, variations, split }) {
  const fs = seeded.client;
  const f = await fs.createFeature(seeded.projectId, { name: feature, type: 'MULTIVARIATE', initial_value: 'off', default_enabled: true, description: '' });
  const options = {};
  for (const key of variations) options[key] = (await fs.createMvOption(seeded.projectId, f.id, { type: 'unicode', string_value: key, default_percentage_allocation: 0, key })).id;
  const metric = await fs.createMetric(seeded.envKey, { name: `${feature} converted`, description: '', aggregation: 'occurrence', direction: 'up', definition: { version: 1, event: `${feature}_converted` } });
  const exp = await fs.createExperiment(seeded.envKey, {
    feature: f.id, name: feature, hypothesis: 'srm check', metrics: [{ metric: metric.id, expected_direction: 'increase' }],
    experiment_rollout: {
      enabled: true, rollout_percentage: 100, feature_state_value: { type: 'string', value: 'off' },
      multivariate_feature_state_values: variations.map((k) => ({ multivariate_feature_option: options[k], percentage_allocation: split[k] ?? 0 })),
      audience: { match: 'any', segment_ids: [] },
    },
  });
  await fs.startExperiment(seeded.envKey, exp.id);
  return exp.id;
}

async function refreshAndRead(fs, envKey, id) {
  await fs.refreshExposures(envKey, id);
  await fs.refreshResults(envKey, id);
  for (let i = 0; i < 240; i++) {
    const [e, r] = await Promise.all([fs.exposures(envKey, id), fs.results(envKey, id)]);
    const done = (x) => x && x.as_of && x.refresh_requested_at && Date.parse(x.as_of) >= Date.parse(x.refresh_requested_at);
    if (done(e?.exposures) && done(r?.results)) return { exposures: e.exposures, results: r.results };
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error('refresh did not finish');
}

const counts = (payload) => {
  const out = {};
  for (const p of payload?.timeseries?.points ?? []) for (const [k, n] of Object.entries(p.new_identities ?? {})) out[k] = (out[k] ?? 0) + n;
  return out;
};

const out = { patched: Boolean(values.patched), n: N, cases: [] };
const stack = await bootFlagsmith({ port, project: 'headcount-srm-verify', patches: values.patched ? ['srm'] : [], log });
try {
  out.flagsmithVersion = stack.version;
  const run = randomBytes(3).toString('hex');
  const seeded = await seedExperiment(stack.url, {
    feature: { name: 'srm_a', control_value: 'off', variations: [{ key: 'treatment', value: 'treatment' }] },
    experiment: { name: 'srm_a', hypothesis: 'srm check', rollout: { enabled: true, rollout_percentage: 100, split: { treatment: 30 }, audience: { match: 'any', segments: [] } } },
    metrics: [{ name: 'srm_a converted', event: 'srm_a_converted', aggregation: 'occurrence' }],
    segments: [],
  }, { log });
  const cases = [
    { id: 'A', feature: 'srm_a', experimentId: seeded.experimentId, shares: { treatment: 0.3, control: 0.7 }, desc: 'split 30/70, every assigned exposure sent' },
    { id: 'B', feature: 'srm_b', variations: ['treatment'], split: { treatment: 50 }, shares: { treatment: 0.5, control: 0.5 }, drop: { treatment: 0.6 }, desc: 'split 50/50, 60% of treatment exposures dropped' },
    { id: 'C', feature: 'srm_c', variations: ['a', 'b'], split: { a: 50, b: 0 }, shares: { a: 0.5, b: 0, control: 0.5 }, extra: { b: 3 }, desc: 'split 50/0/50, 3 exposures claim the zero-share variant b' },
  ];
  for (const c of cases) {
    if (!c.experimentId) c.experimentId = await addExperiment(seeded, c);
    const served = {};
    const events = [];
    for (let i = 1; i <= N; i++) {
      const identifier = `srm-${run}-${c.id}-${i}`;
      const body = await evaluate(stack.url, seeded.envKey, identifier);
      const flag = (body.flags ?? []).find((x) => x.feature?.name === c.feature);
      const inExp = Boolean(flag?.metadata?.experiment?.in_experiment ?? flag?.experiment?.in_experiment);
      const variant = flag?.variant ?? null;
      if (i === 1 && (!inExp || variant == null)) throw new Error(`first identity not in experiment: ${JSON.stringify(flag).slice(0, 600)}`);
      if (!inExp || variant == null) { served.notInExperiment = (served.notInExperiment ?? 0) + 1; continue; }
      served[variant] = (served[variant] ?? 0) + 1;
      const dropRate = c.drop?.[variant] ?? 0;
      // Deterministic drop: every identity whose index falls in the first dropRate of each 10.
      if (dropRate && (i % 10) < dropRate * 10) continue;
      events.push(exposure(c.feature, identifier, variant, c.experimentId));
    }
    for (const [variant, k] of Object.entries(c.extra ?? {})) for (let j = 1; j <= k; j++) events.push(exposure(c.feature, `srm-${run}-${c.id}-extra-${j}`, variant, c.experimentId));
    await postEvents(stack.url, seeded.envKey, events);
    await new Promise((res) => setTimeout(res, 1500));
    const fsData = await refreshAndRead(seeded.client, seeded.envKey, c.experimentId);
    const observed = counts(fsData.exposures.payload);
    const independent = chiSquareP(observed, c.shares);
    const srm = fsData.results.payload?.srm_p_value ?? null;
    const row = {
      case: c.id, desc: c.desc, servedByFlagsmith: served, exposureEventsSent: events.length,
      exposuresCounted: observed, excluded: fsData.exposures.payload?.excluded_identities ?? null,
      configuredShares: c.shares, srm_p_value: srm, independent,
      agrees: srm == null ? null : Math.abs(srm - independent.p) <= 1e-9 + 1e-6 * independent.p,
    };
    out.cases.push(row);
    console.log(JSON.stringify(row));
  }
} finally {
  await stack.down();
}
if (values.out) writeFileSync(values.out, JSON.stringify(out, null, 1));
