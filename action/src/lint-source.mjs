// headcount lint without an experiment file: the source-only rules.
//
// A first-time user has no .headcount/experiment.json yet (`headcount export` writes it). Rather
// than stop, lint runs the rules that need only the code, and says plainly which ones are off.
//
// Off without the export (they compare the code with the experiment):
//   metric-event-not-sent, event-near-miss   the metric event names
//   unkeyed-variation, split-unknown-key     the variation keys and the split
//   trait-not-set                            the audience segment's traits
//   flag-never-read                          the experiment flag's name
// On without the export:
//   identify-after-read, never-identified    for every flag read with getExperimentFlag(), the
//                                            call that marks an experiment read (with the export,
//                                            any read of the exported flag counts)
//   conditional-identify, reset-before-event, no-flush, timestamp-seconds, large-payload

import { performance } from 'node:perf_hooks';
import { lintSources, collectFiles, parser } from './lint.mjs';
import { loadDiff } from './diff.mjs';
import { HeadcountError } from './ui.mjs';

export const NEEDS_EXPORT = ['metric-event-not-sent', 'event-near-miss', 'unkeyed-variation', 'split-unknown-key', 'trait-not-set', 'flag-never-read'];
export const SOURCE_ONLY = ['identify-after-read', 'never-identified', 'conditional-identify', 'reset-before-event', 'no-flush', 'timestamp-seconds', 'large-payload'];

/** Flag names passed to getExperimentFlag() as a literal or a constant lint can resolve. */
export function experimentFlagsInSource(raw) {
  const files = raw.map((f) => parser.makeFile(f.rel, f.text));
  const ctx = parser.buildContext(files);
  const names = new Set();
  for (const file of files) {
    for (const call of parser.findCalls(file, ['getExperimentFlag'])) {
      if (!call.args.length) continue;
      for (const v of parser.resolveStrings(ctx, file, ...call.args[0]).values) names.add(v.value);
    }
  }
  return [...names];
}

/** lintSources() with no experiment: once per experiment flag found, findings merged. */
export function lintSourcesWithoutExport({ files, diff = [] }) {
  const flags = experimentFlagsInSource(files);
  const specs = flags.length ? flags.map((name) => ({ feature: { name } })) : [{}];
  const runs = specs.map((spec) => lintSources({ spec, files, diff }));
  const seen = new Set();
  const findings = [];
  for (const run of runs) {
    for (const f of run.findings) {
      if (!SOURCE_ONLY.includes(f.rule)) continue;
      const key = `${f.rule}|${f.location?.file}:${f.location?.line}|${f.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(f);
    }
  }
  findings.sort((x, y) => (x.level === y.level ? 0 : x.level === 'error' ? -1 : 1));
  // With no metrics, every event sent is "unmatched"; that list says nothing here.
  return { ...runs[0], findings, unmatchedEvents: [], experimentFlags: flags };
}

/** lint() for an app with no experiment file. Same result shape, with sourceOnly: true. */
export function lintWithoutExport({ cwd, specPath, base, diffFile, src, exclude = [], started = performance.now() }) {
  const files = collectFiles(cwd, { src: src?.length ? src : ['.'], exclude });
  if (!files.length) {
    throw new HeadcountError(`No experiment file at ${specPath}, and no JavaScript or TypeScript source found under ${cwd}.`, 'Run lint in the app\'s folder (or pass --cwd / --src). `headcount export` writes the experiment file.');
  }
  const diff = diffFile || base ? loadDiff({ diffFile, base, cwd }) : [];
  const result = lintSourcesWithoutExport({ files, diff });
  const errors = result.findings.filter((f) => f.level === 'error').length;
  const warnings = result.findings.filter((f) => f.level === 'warning').length;
  return { ...result, cwd, experiment: null, spec: null, sourceOnly: true, errors, warnings, diffLines: diff.length, ms: performance.now() - started };
}

export const SOURCE_ONLY_NOTE =
  'Source-only: no experiment file read (.headcount/experiment.json), so the rules that compare the code with the experiment (metric event names, variation keys, the split, audience traits) are off. Run `headcount export` once and commit the file to turn them on.';
