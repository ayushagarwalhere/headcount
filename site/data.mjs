// Copy recorded benchmark runs into site/data/, ready for the landing page build.
//
//   node site/data.mjs [--bench sample-app/.run/bench] [--lint-only]
//
// For every case folder with a full run record it writes data/<case>.json (the same whitelisted
// report data report.html uses), and data/bench.json with the benchmark rows. Durations only:
// the script refuses to write anything that contains an ISO date.

import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resultFromRunDir } from '../action/report/render.mjs';
import { reportData, stripDates } from '../action/src/report-html.mjs';
import { FAULTS } from '../sample-app/faults/faults.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const { values } = parseArgs({ options: { bench: { type: 'string' }, 'lint-only': { type: 'boolean' } } });
const bench = resolve(values.bench ?? join(here, '..', 'sample-app', '.run', 'bench'));
const out = join(here, 'data');
const ISO = /\d{4}-\d{2}-\d{2}|as_of|refresh_requested_at/;

mkdirSync(out, { recursive: true });

// The lint benchmark's summary sentences (faults/lint-bench.mjs), copied verbatim.
function copyLint() {
  const src = join(bench, '..', 'lint-bench', 'results.json');
  if (!existsSync(src)) return false;
  const text = JSON.stringify({ summary: JSON.parse(readFileSync(src, 'utf8')).summary });
  if (ISO.test(text)) throw new Error('a timestamp survived into lint-bench.json');
  writeFileSync(join(out, 'lint-bench.json'), `${text}
`);
  return true;
}
if (values['lint-only']) {
  console.log(copyLint() ? 'site/data: lint-bench.json' : 'site/data: no lint benchmark recorded');
  process.exit(0);
}
for (const f of readdirSync(out)) if (f.endsWith('.json')) rmSync(join(out, f));
copyLint();

const cases = [
  { id: 'unchanged', title: 'No change (baseline)', cause: null, doc: null, baseline: true },
  { id: 'unchanged-http', title: 'No change (baseline), checkout API', cause: null, doc: null, baseline: true },
  ...FAULTS,
];
// The static pre-check's verdict on each patch, from faults/lint-bench.mjs (both baselines share one row).
const lintRows = (() => {
  const p = join(bench, '..', 'lint-bench', 'results.json');
  if (!existsSync(p)) return null;
  return new Map(JSON.parse(readFileSync(p, 'utf8')).rows.map((r) => [r.id, r]));
})();
const lintLabel = (c) => {
  const l = lintRows?.get(c.baseline ? 'unchanged' : c.id);
  if (!l) return null;
  return l.exit === 1 ? `error: ${l.causes.join(', ')}` : l.flagged ? `warning only: ${l.causes.join(', ')}` : 'clean';
};
const rows = [];
let written = 0;
for (const c of cases) {
  const dir = join(bench, c.id);
  const rowFile = join(dir, 'row.json');
  if (!existsSync(rowFile)) continue;
  const row = JSON.parse(readFileSync(rowFile, 'utf8'));
  const keep = {
    id: row.id,
    title: c.title,
    doc: c.doc ?? null,
    expectedCause: row.expectedCause,
    path: row.driver === 'http' ? 'server, local eval' : 'browser',
    lint: lintLabel(c),
    unitTests: row.unitTests,
    dashboard: row.dashboard,
    stockCaught: row.stockCaught,
    headcountExit: row.headcountExit,
    headcountCaught: row.headcountCaught,
    causeNamed: row.causeNamed,
    firstCause: row.firstCause ? { id: row.firstCause.id, title: stripDates(row.firstCause.title), because: stripDates(row.firstCause.because), location: row.firstCause.location ? { file: row.firstCause.location.file, line: row.firstCause.location.line } : null } : null,
    bootToVerdictMs: row.bootToVerdictMs,
    tracers: row.tracers,
    minPerArm: row.minPerArm ?? null,
    data: false,
  };
  const full = ['result.json', 'flagsmith-responses.json', 'journal.jsonl'].every((f) => existsSync(join(dir, f)));
  if (full && (row.headcountExit === 0 || row.headcountExit === 1)) {
    const result = resultFromRunDir(dir, { appDir: join(bench, '..', '..') });
    const data = reportData(result, { source: `bench:${c.id}`, benchTitle: c.title });
    const text = JSON.stringify(data);
    if (ISO.test(text)) throw new Error(`${c.id}: a timestamp survived into the site data`);
    writeFileSync(join(out, `${c.id}.json`), `${text}\n`);
    keep.data = true;
    written += 1;
  }
  rows.push(keep);
}
// The summary sentences come from bench.mjs's own output, copied verbatim.
const md = existsSync(join(bench, 'results.md')) ? readFileSync(join(bench, 'results.md'), 'utf8') : '';
const summary = md.split(/\r?\n/).filter((l) => /^(Planted faults with a cause|Stock pipeline caught|Lint \(static|Headcount failed the pull request)/.test(l));
const benchJson = JSON.stringify({ rows, summary, faults: FAULTS.map((f) => ({ id: f.id, title: f.title, cause: f.cause, doc: f.doc })) });
if (ISO.test(benchJson)) throw new Error('a timestamp survived into bench.json');
writeFileSync(join(out, 'bench.json'), `${benchJson}\n`);
console.log(`site/data: ${written} case files, ${rows.length} benchmark rows`);
