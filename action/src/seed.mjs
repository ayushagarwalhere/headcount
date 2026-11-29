// Recreate the committed experiment (.headcount/experiment.json) on a fresh Flagsmith instance:
// organisation, project, environment, the "Flagsmith database" warehouse connection, audience
// segments, the multivariate flag with keyed variations, the metrics, the experiment with its
// rollout and split, and then start it.

import { randomBytes } from 'node:crypto';
import { Flagsmith } from './flagsmith.mjs';
import { HeadcountError } from './ui.mjs';

export const CI_ROLLOUT_PERCENTAGE = 100;

/** Multivariate option body for a variation value. */
function optionValue(value) {
  if (typeof value === 'boolean') return { type: 'bool', boolean_value: value };
  if (Number.isInteger(value)) return { type: 'int', integer_value: value };
  return { type: 'unicode', string_value: String(value) };
}

/**
 * spec: the parsed experiment file. opts.keepRollout keeps the exported rollout percentage
 * instead of raising it to 100% (raising it enrolls every tracer; split and audience stay).
 */
export async function seedExperiment(baseUrl, spec, { keepRollout = false, log, email = 'ci@headcount.invalid' } = {}) {
  const fs = new Flagsmith(baseUrl);
  const password = `Hc-${randomBytes(12).toString('hex')}!`;
  // `headcount mutate` seeds one instance many times, so it passes a fresh email each time.
  await fs.signUp(email, password);
  const org = await fs.createOrganisation('Headcount CI');
  const project = await fs.createProject('Headcount CI', org.id);
  const env = await fs.createEnvironment('ci', project.id);
  const envKey = env.api_key;
  log?.detail(`organisation, project and environment created (environment key ${envKey})`);
  // Server-side apps that evaluate locally fetch the environment document with this key.
  const serverKey = (await fs.createServerKey(envKey, 'headcount-ci-server')).key;
  log?.detail('server-side environment key created (passed to the app as FLAGSMITH_SERVER_KEY)');

  const warehouse = await fs.createWarehouseConnection(envKey);
  log?.detail(`warehouse connection "${warehouse.name}" status ${warehouse.status}`);

  // Audience segments first, so the rollout can reference them.
  const segmentIds = {};
  for (const seg of spec.segments ?? []) {
    const created = await fs.createSegment(project.id, { name: seg.name, description: seg.description ?? '', rules: seg.rules });
    segmentIds[seg.name] = created.id;
  }

  // The flag, then each variation through the mv-options endpoint (the only place `key` is writable).
  const f = spec.feature;
  const feature = await fs.createFeature(project.id, {
    name: f.name,
    type: 'MULTIVARIATE',
    initial_value: f.control_value ?? '',
    default_enabled: true,
    description: f.description ?? '',
  });
  const optionIds = {};
  for (const v of f.variations ?? []) {
    const body = { ...optionValue(v.value), default_percentage_allocation: 0 };
    if (v.key != null && v.key !== '') body.key = v.key;
    const opt = await fs.createMvOption(project.id, feature.id, body);
    optionIds[v.key ?? `value:${v.value}`] = opt.id;
  }

  const metricIds = [];
  for (const m of spec.metrics ?? []) {
    const metric = await fs.createMetric(envKey, {
      name: m.name,
      description: m.description ?? '',
      aggregation: m.aggregation,
      direction: m.direction ?? 'up',
      definition: { version: 1, event: m.event },
    });
    metricIds.push({ id: metric.id, expected_direction: m.expected_direction ?? 'increase', spec: m });
  }

  const r = spec.experiment.rollout;
  const split = (f.variations ?? []).map((v) => ({
    multivariate_feature_option: optionIds[v.key ?? `value:${v.value}`],
    percentage_allocation: Number(r.split?.[v.key ?? `value:${v.value}`] ?? 0),
  }));
  const audienceSegments = (r.audience?.segments ?? []).map((name) => {
    if (!(name in segmentIds)) throw new HeadcountError(`Audience segment "${name}" is not defined in the experiment file's segments.`);
    return segmentIds[name];
  });
  const rolloutPercentage = keepRollout ? Number(r.rollout_percentage) : CI_ROLLOUT_PERCENTAGE;
  const experiment = await fs.createExperiment(envKey, {
    feature: feature.id,
    name: spec.experiment.name,
    hypothesis: spec.experiment.hypothesis ?? '',
    metrics: metricIds.map((m) => ({ metric: m.id, expected_direction: m.expected_direction })),
    experiment_rollout: {
      enabled: r.enabled ?? true,
      rollout_percentage: rolloutPercentage,
      feature_state_value: r.value ?? { type: 'string', value: f.control_value ?? '' },
      multivariate_feature_state_values: split,
      audience: { match: r.audience?.match ?? 'any', segment_ids: audienceSegments },
    },
  });
  await fs.startExperiment(envKey, experiment.id);
  log?.detail(
    `experiment "${spec.experiment.name}" started: rollout ${rolloutPercentage}%${keepRollout ? '' : ` (exported ${r.rollout_percentage}%)`}, split ${split.map((s) => s.percentage_allocation).join('/')} plus control, audience ${audienceSegments.length ? (r.audience.segments.join(', ')) : 'everyone'}`,
  );

  return {
    client: fs,
    envKey,
    serverKey,
    projectId: project.id,
    featureId: feature.id,
    experimentId: experiment.id,
    warehouseId: warehouse.id,
    rolloutPercentage,
    metrics: metricIds.map((m) => ({ id: m.id, ...m.spec })),
    // The throwaway instance's own user, for the dashboard screenshot (src/dashboard-shot.mjs).
    login: { email, password },
  };
}
