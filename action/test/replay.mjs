// The steps run.mjs takes after the refresh, for replaying a recorded run.
import { readFileSync } from 'node:fs';
import { judge } from '../src/verdict.mjs';
import { findCauses } from '../src/causes.mjs';
import { dedupeJournal, buildSent } from '../src/driver.mjs';
import { tracerFacts, otherExposures } from '../src/proxy.mjs';
import { parseUnifiedDiff } from '../src/diff.mjs';

export function loadFixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
}

export function replay(fx, mutate = (x) => x) {
  const f = structuredClone(fx);
  mutate(f);
  const journal = dedupeJournal(f.journal);
  const opts = { feature: f.spec.feature.name, tracerPrefix: f.tracerPrefix };
  const facts = tracerFacts(f.records, opts);
  const { sent, journal: judged } = buildSent(journal, facts, otherExposures(f.records, opts));
  const verdict = judge({ spec: f.spec, sent, flagsmith: f.flagsmith });
  const causes = verdict.passed
    ? []
    : findCauses({
        spec: f.spec,
        verdict,
        records: f.records,
        facts,
        journal: judged,
        instance: f.instance,
        diff: f.patch ? parseUnifiedDiff(f.patch) : [],
        tracerPrefix: f.tracerPrefix,
      });
  return { verdict, causes, sent, journal: judged };
}
