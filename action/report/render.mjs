// Render report.html again from a recorded run folder or a test fixture, without booting anything.
//
//   node report/render.mjs <run dir> [--out <file>] [--source bench:<id>] [--title "<fault title>"]
//   node report/render.mjs --fixture test/fixtures/clean-run.json [--out <file>]
//   node report/render.mjs --error "<message>" --hint "<next step>" --experiment <file> [--out <file>]
//
// The verdict is recomputed by the engine's own judge() from Flagsmith's recorded payloads, so
// the page shows exactly what the live run showed.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { judge } from '../src/verdict.mjs';
import { readJournal, dedupeJournal, buildSent } from '../src/driver.mjs';
import { tracerFacts, otherExposures } from '../src/proxy.mjs';
import { findCauses } from '../src/causes.mjs';
import { parseUnifiedDiff } from '../src/diff.mjs';
import { flagsmithState } from '../src/flagsmith-state.mjs';

/** The steps run.mjs takes after the refresh: the same sent totals, the same verdict. */
function judgeRecorded({ spec, journal, records, flagsmith, tracerPrefix }) {
  const opts = { feature: spec.feature.name, tracerPrefix };
  const facts = records ? tracerFacts(records, opts) : null;
  const { sent, journal: judged } = buildSent(dedupeJournal(journal), facts, records ? otherExposures(records, opts) : undefined);
  return { verdict: judge({ spec, sent, flagsmith }), facts, judged };
}
import { reportData, htmlReport, errorReport } from '../src/report-html.mjs';

export function resultFromRunDir(dir, { appDir } = {}) {
  const read = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const saved = read('result.json');
  const fsData = read('flagsmith-responses.json');
  const specFile = existsSync(join(dir, 'experiment.json'))
    ? join(dir, 'experiment.json')
    : join(appDir ?? resolve(dir, '..', '..', '..'), '.headcount', 'experiment.json');
  const spec = JSON.parse(readFileSync(specFile, 'utf8'));
  const journal = readJournal(join(dir, 'journal.jsonl'));
  const records = existsSync(join(dir, 'proxy-records.json')) ? JSON.parse(readFileSync(join(dir, 'proxy-records.json'), 'utf8')) : null;
  const { verdict } = judgeRecorded({ spec, journal, records, flagsmith: fsData, tracerPrefix: `hc-${saved.run}-` });
  const out = {
    run: saved.run,
    passed: verdict.passed,
    spec,
    verdict,
    causes: saved.causes ?? [],
    timing: saved.timing ?? {},
    notes: saved.notes ?? [],
    metrics: fsData.metrics,
    exposures: fsData.exposures,
    results: fsData.results,
    flagsmithVersion: saved.flagsmithVersion,
    tracersSent: saved.tracers,
    unfinishedJourneys: saved.unfinished,
    instance: fsData.instance ?? null,
    experiment: fsData.experiment ?? null,
    dashboardStatus: saved.dashboardStatus ?? null,
    paths: { journal: join(dir, 'journal.jsonl'), records: join(dir, 'proxy-records.json'), summary: join(dir, 'summary.md') },
  };
  out.flagsmith = flagsmithState(out);
  return out;
}

export function resultFromFixture(fx, extra = {}) {
  const { verdict, facts, judged } = judgeRecorded({ spec: fx.spec, journal: fx.journal, records: fx.records, flagsmith: fx.flagsmith, tracerPrefix: fx.tracerPrefix });
  const causes = extra.causes ?? (verdict.passed ? [] : findCauses({ spec: fx.spec, verdict, records: fx.records, facts, journal: judged, instance: fx.instance, diff: fx.patch ? parseUnifiedDiff(fx.patch) : [], tracerPrefix: fx.tracerPrefix }));
  const run = fx.tracerPrefix.replace(/^hc-/, '').replace(/-$/, '');
  const out = {
    run,
    passed: verdict.passed,
    spec: fx.spec,
    verdict,
    causes,
    timing: extra.timing ?? {},
    notes: extra.notes ?? [],
    metrics: fx.flagsmith.metrics,
    exposures: fx.flagsmith.exposures,
    results: fx.flagsmith.results,
    flagsmithVersion: extra.flagsmithVersion ?? null,
    instance: fx.instance ?? null,
    journal: fx.journal,
    records: fx.records,
    tracerPrefix: fx.tracerPrefix,
    experiment: fx.experiment ?? null,
    paths: {},
  };
  out.flagsmith = flagsmithState(out);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      source: { type: 'string' },
      title: { type: 'string' },
      fixture: { type: 'string' },
      app: { type: 'string' },
      error: { type: 'string' },
      hint: { type: 'string' },
      experiment: { type: 'string' },
      data: { type: 'string' },
    },
  });
  let html;
  let data = null;
  if (values.error) {
    const spec = values.experiment ? JSON.parse(readFileSync(values.experiment, 'utf8')) : undefined;
    html = errorReport({ message: values.error, hint: values.hint, spec, run: '' });
  } else {
    const result = values.fixture
      ? resultFromFixture(JSON.parse(readFileSync(values.fixture, 'utf8')))
      : resultFromRunDir(resolve(positionals[0] ?? '.'), { appDir: values.app && resolve(values.app) });
    data = reportData(result, { source: values.source ?? 'local', benchTitle: values.title });
    html = htmlReport(data);
  }
  const out = resolve(values.out ?? 'report.html');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  if (values.data && data) writeFileSync(resolve(values.data), `${JSON.stringify(data, null, 1)}\n`);
  console.log(`wrote ${out} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
}
