// The committed experiment file, `.headcount/experiment.json` (version 1).
//
// {
//   "version": 1,
//   "feature":    { "name", "description", "control_value", "variations": [{ "key", "value" }] },
//   "experiment": { "name", "hypothesis", "rollout": { "enabled", "rollout_percentage",
//                   "value": { "type", "value" }, "split": { <variation key>: percentage },
//                   "audience": { "match": "any"|"all", "segments": [<segment name>] } } },
//   "metrics":    [{ "name", "event", "aggregation", "direction", "expected_direction" }],
//   "segments":   [{ "name", "description", "rules": <Flagsmith segment rules> }]
// }
//
// It holds no keys and no identities, so it is safe to commit, and a pull request diff shows
// every change to the experiment.

import { HeadcountError } from './ui.mjs';

const AGGREGATIONS = ['occurrence', 'count', 'sum', 'mean'];

export function validateSpec(spec, file = 'experiment file') {
  const problems = [];
  const need = (cond, msg) => {
    if (!cond) problems.push(msg);
  };
  need(spec && typeof spec === 'object', 'the file is not a JSON object');
  if (!problems.length) {
    need(spec.version === 1, `"version" must be 1 (found ${JSON.stringify(spec.version)})`);
    need(typeof spec.feature?.name === 'string' && spec.feature.name, '"feature.name" is required');
    need(Array.isArray(spec.feature?.variations) && spec.feature.variations.length > 0, '"feature.variations" needs at least one variation');
    need(typeof spec.experiment?.name === 'string', '"experiment.name" is required');
    need(spec.experiment?.rollout && typeof spec.experiment.rollout === 'object', '"experiment.rollout" is required');
    need(Array.isArray(spec.metrics) && spec.metrics.length > 0, '"metrics" needs at least one metric');
    for (const [i, m] of (spec.metrics ?? []).entries()) {
      need(typeof m.event === 'string' && m.event, `metrics[${i}].event is required`);
      need(AGGREGATIONS.includes(m.aggregation), `metrics[${i}].aggregation must be one of ${AGGREGATIONS.join(', ')}`);
    }
    const split = spec.experiment?.rollout?.split ?? {};
    const total = Object.values(split).reduce((a, b) => a + Number(b), 0);
    need(total <= 100, `the split allocates ${total}%, more than 100%`);
    const segNames = new Set((spec.segments ?? []).map((s) => s.name));
    for (const name of spec.experiment?.rollout?.audience?.segments ?? []) {
      need(segNames.has(name), `audience segment "${name}" is not defined under "segments"`);
    }
  }
  if (problems.length) {
    throw new HeadcountError(`${file} is not a valid Headcount experiment file:\n  - ${problems.join('\n  - ')}`, 'Re-run `headcount export` to regenerate it.');
  }
  return spec;
}
