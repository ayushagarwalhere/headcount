// Turn a live `headcount watch` run (sample-app/faults/webhook-demo.mjs) into the test fixture.
//
//   node test/record-webhook.mjs <demo dir> [out file]
//
// Keeps Flagsmith's webhook bodies byte for byte except that timestamps become
// "SYNTHETIC-TIMESTAMP" and the throwaway environment key becomes a synthetic one. Changing the
// body breaks Flagsmith's signature, so each verified delivery is re-signed with the fixture's
// fake secret (the live signatures were checked by the receiver during the run; `liveVerified`
// records that). Also keeps the Admin API answers the export read before and after the change,
// and the pull request files the live run wrote, scrubbed the same way.

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { signPayload } from '../src/webhook.mjs';

const [demoDir, outFile = new URL('./fixtures/webhook/rollout-drift.json', import.meta.url)] = process.argv.slice(2);
if (!demoDir) {
  console.error('usage: node test/record-webhook.mjs <demo dir> [out file]');
  process.exit(2);
}

const SECRET = 'fixture-secret-not-a-real-key';
const SYNTHETIC_ENV = 'SYNTHETICENVKEYnotreal0';
const demo = JSON.parse(readFileSync(join(demoDir, 'demo.json'), 'utf8'));
const realEnv = demo.ids.envKey;
const scrub = (s) =>
  String(s)
    .split(realEnv)
    .join(SYNTHETIC_ENV)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, 'SYNTHETIC-TIMESTAMP')
    .replace(/\d{4}-\d{2}-\d{2}/g, 'SYNTHETIC-DATE')
    .replace(/\b\d{2}:\d{2}:\d{2}\b/g, 'SYNTHETIC-TIME');
const scrubJson = (x) => JSON.parse(scrub(JSON.stringify(x)));

const deliveries = readFileSync(join(demoDir, 'deliveries.jsonl'), 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .map((d) => {
    const body = scrub(d.body);
    return {
      liveVerified: d.verified,
      liveStatus: d.status,
      signature: d.verified ? signPayload(body, SECRET) : d.signature,
      body,
    };
  });

const proposalDirs = readdirSync(join(demoDir, 'proposals')).map((n) => join(demoDir, 'proposals', n));
const proposalFor = (needle) => {
  const dir = proposalDirs.find((d) => readFileSync(join(d, 'pr-title.txt'), 'utf8').includes(needle));
  if (!dir) throw new Error(`no proposal titled with "${needle}"`);
  return {
    file: '.headcount/experiment.json',
    title: readFileSync(join(dir, 'pr-title.txt'), 'utf8').trim(),
    body: scrub(readFileSync(join(dir, 'pr-body.md'), 'utf8')),
    diff: readFileSync(join(dir, 'change.diff'), 'utf8'),
  };
};
const expMeta = demo.adminBefore[`/environments/${realEnv}/experiments/${demo.ids.experimentId}/`];

const fixture = {
  about:
    'Recorded from headcount watch against a throwaway Flagsmith 2.295.2: rollout PATCHes on the sample experiment: 10% -> 25%, then a burst 30%, 35%, 40%, then 40% again. Timestamps and the environment key are synthetic; verified bodies are re-signed with the fake secret below.',
  secret: SECRET,
  ids: {
    envKey: SYNTHETIC_ENV,
    projectId: demo.ids.projectId,
    experimentId: demo.ids.experimentId,
    featureId: demo.ids.featureId,
    metricIds: (expMeta.metrics ?? []).map((m) => m.metric),
    segmentIds: (expMeta.experiment_rollout?.audience?.segments ?? []).map((s) => s.id),
  },
  live: {
    unsignedStatus: demo.unsigned,
    badlySignedStatus: demo.badlySigned,
    privateAddressWebhook: scrubJson(demo.privateAddress),
    exportCheckAfter: scrub(demo.checkAfter?.output ?? '').replace(/\S*experiment\.json/g, '.headcount/experiment.json'),
  },
  committed: readFileSync(join(demoDir, 'repo', '.headcount', 'experiment.json'), 'utf8'),
  deliveries,
  admin: { before: scrubJson(demo.adminBefore), after: scrubJson(demo.adminAfter), final: scrubJson(demo.adminFinal) },
  expected: proposalFor('10 -> 25'),
  expectedBurst: proposalFor('10 -> 40'),
  stages: { A: demo.stageA, B: demo.stageB, C: demo.stageC },
};

writeFileSync(outFile, `${JSON.stringify(fixture, null, 1)}\n`);
console.log(`wrote ${outFile}: ${deliveries.length} deliveries (${deliveries.filter((d) => d.liveVerified).length} verified live)`);
