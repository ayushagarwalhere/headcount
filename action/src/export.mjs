// `headcount export`: read the live experiment through the Admin API and write
// .headcount/experiment.json. `--check` compares the live experiment with the committed copy.
//
// A person runs this once, on their own machine, with an admin credential that never goes into
// CI. The file holds no keys.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { Flagsmith } from './flagsmith.mjs';
import { HeadcountError } from './ui.mjs';
import { validateSpec } from './spec.mjs';

const list = (x) => (Array.isArray(x) ? x : x?.results ?? []);

function variationValue(o) {
  if (o.type === 'int') return o.integer_value;
  if (o.type === 'bool') return o.boolean_value;
  return o.string_value;
}

/** Strip Flagsmith's ids from segment rules so the file is portable between instances. */
export function portableRules(rules) {
  return (rules ?? []).map((r) => ({
    type: r.type,
    rules: portableRules(r.rules),
    conditions: (r.conditions ?? []).map((cond) => {
      const out = { property: cond.property, operator: cond.operator, value: cond.value };
      if (cond.description) out.description = cond.description;
      return out;
    }),
  }));
}

/** The live experiment for a name (or feature name) or numeric id; an active one wins over a completed one. */
export async function findExperiment(fs, environment, experiment) {
  if (/^\d+$/.test(String(experiment))) return fs.getExperiment(environment, experiment);
  const found = list(await fs.listExperiments(environment, `?q=${encodeURIComponent(experiment)}`)).filter(
    (e) => e.name === experiment || e.feature?.name === experiment,
  );
  if (!found.length) throw new HeadcountError(`No experiment named "${experiment}" in environment ${environment}.`);
  const active = found.find((e) => e.status !== 'completed') ?? found[0];
  return fs.getExperiment(environment, active.id);
}

export async function buildSpec({ api, auth, environment, experiment }) {
  const fs = new Flagsmith(api, auth);
  const env = await fs.get(`/environments/${environment}/`);
  const exp = await findExperiment(fs, environment, experiment);
  const rollout = exp.experiment_rollout;
  if (!rollout) throw new HeadcountError(`Experiment "${exp.name}" has no rollout yet.`, 'Set its rollout in Flagsmith, then export again.');

  const options = exp.feature.multivariate_options ?? [];
  const featureDetail = await fs.get(`/projects/${env.project}/features/${exp.feature.id}/`).catch(() => ({}));
  exp.feature.description = featureDetail.description ?? '';
  const optionKey = new Map(options.map((o) => [o.id, o.key ?? `value:${variationValue(o)}`]));

  const metrics = [];
  for (const m of exp.metrics ?? []) {
    const metric = await fs.get(`/environments/${environment}/experiment-metrics/${m.metric}/`);
    metrics.push({
      name: metric.name,
      event: metric.definition?.event,
      aggregation: metric.aggregation,
      direction: metric.direction,
      expected_direction: m.expected_direction,
    });
  }

  const segments = [];
  for (const s of rollout.audience?.segments ?? []) {
    const seg = await fs.getSegment(env.project, s.id);
    segments.push({ name: seg.name, description: seg.description ?? '', rules: portableRules(seg.rules) });
  }

  return validateSpec({
    version: 1,
    feature: {
      name: exp.feature.name,
      description: exp.feature.description ?? '',
      control_value: exp.feature.initial_value ?? rollout.feature_state_value?.value ?? '',
      variations: options.map((o) => ({ key: o.key ?? null, value: variationValue(o) })),
    },
    experiment: {
      name: exp.name,
      hypothesis: exp.hypothesis ?? '',
      rollout: {
        enabled: rollout.enabled,
        rollout_percentage: rollout.rollout_percentage,
        value: rollout.feature_state_value,
        split: Object.fromEntries(
          (rollout.multivariate_feature_state_values ?? []).map((v) => [optionKey.get(v.multivariate_feature_option), v.percentage_allocation]),
        ),
        audience: { match: rollout.audience?.match ?? 'any', segments: (rollout.audience?.segments ?? []).map((s) => s.name) },
      },
    },
    metrics,
    segments,
  });
}

/** Differences between two specs, as "path: committed -> live" lines. */
export function diffSpecs(committed, live, path = '') {
  const out = [];
  const isObj = (x) => x && typeof x === 'object';
  if (isObj(committed) && isObj(live)) {
    const keys = new Set([...Object.keys(committed), ...Object.keys(live)]);
    for (const k of keys) out.push(...diffSpecs(committed[k], live[k], path ? `${path}.${k}` : k));
    return out;
  }
  if (JSON.stringify(committed) !== JSON.stringify(live)) {
    out.push(`${path}: ${JSON.stringify(committed)} -> ${JSON.stringify(live)}`);
  }
  return out;
}

export async function exportCommand({ api, token, apiKey, environment, experiment, out, check }) {
  if (!api || !environment || !experiment) {
    throw new HeadcountError(
      'export needs --api, --environment and --experiment.',
      'Example: headcount export --api https://api.flagsmith.com --environment <env key> --experiment "PayPal button at checkout" (credential in FLAGSMITH_ADMIN_TOKEN or FLAGSMITH_ADMIN_API_KEY)',
    );
  }
  if (!token && !apiKey) {
    throw new HeadcountError('export needs an admin credential.', 'Set FLAGSMITH_ADMIN_TOKEN (a user token) or FLAGSMITH_ADMIN_API_KEY (an organisation API key). It is used on this machine only.');
  }
  const live = await buildSpec({ api, auth: token ? { token } : { apiKey }, environment, experiment });
  if (check) {
    if (!existsSync(out)) throw new HeadcountError(`Nothing to check: ${out} does not exist.`, 'Run headcount export first.');
    const committed = JSON.parse(readFileSync(out, 'utf8'));
    return { live, drift: diffSpecs(committed, live) };
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(live, null, 2)}\n`);
  return { live, drift: [] };
}
