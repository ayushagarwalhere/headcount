// Turn a recorded `headcount run` directory into a test fixture.
//
//   node test/record-fixture.mjs <run dir> <app dir> <fixture name> [patch file]
//
// Keeps Flagsmith's exposures and results payloads, the proxy record and the tests' journal
// exactly as recorded, except that wall-clock times are removed: `as_of`, `refresh_requested_at`
// and time buckets become "redacted", and event and request times become offsets from the first
// one. The verdict and the cause finder never read absolute times, so the fixture still drives
// them exactly as the live run did.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [runDir, appDir, name, patchFile] = process.argv.slice(2);
if (!name) {
  console.error('usage: node test/record-fixture.mjs <run dir> <app dir> <fixture name> [patch file]');
  process.exit(2);
}

const read = (f) => JSON.parse(readFileSync(join(runDir, f), 'utf8'));
const fsData = read('flagsmith-responses.json');
const records = read('proxy-records.json');
const result = read('result.json');
const journal = readFileSync(join(runDir, 'journal.jsonl'), 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((l) => JSON.parse(l));
// The run directory keeps the experiment file the run used (a patch may have changed it).
const spec = JSON.parse(
  readFileSync(existsSync(join(runDir, 'experiment.json')) ? join(runDir, 'experiment.json') : join(appDir, '.headcount', 'experiment.json'), 'utf8'),
);

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (['as_of', 'refresh_requested_at', 'last_error_at', 'bucket'].includes(k)) return [k, v == null ? v : 'redacted'];
        return [k, redact(v)];
      }),
    );
  }
  return value;
}

const all = [...records.lookups, ...records.batches, ...records.other];
const t0 = Math.min(...all.map((r) => r.at));
const firstEventTs = Math.min(
  ...records.batches.flatMap((b) => b.events.map((e) => e.timestamp)).filter((t) => typeof t === 'number' && t > 1e12),
);
const rel = (r) => ({ ...r, at: r.at - t0 });
const relRecords = {
  lookups: records.lookups.map(rel),
  other: records.other.map(rel),
  batches: records.batches.map((b) => ({
    ...rel(b),
    // Flagsmith's rejection messages can quote a date ("must be after <date>"); keep the rest.
    rejected: (b.rejected ?? []).map((r) => ({ ...r, error: String(r.error).replace(/\d{4}-\d{2}-\d{2}/g, '<date>') })),
    // Millisecond timestamps become offsets. A timestamp sent in the wrong unit is still a point in
    // time, so only its digit count is kept ("digits:10"), which is all the cause finder reads.
    events: b.events.map((e) => ({
      ...e,
      value: typeof e.value === 'string' && e.value.length > 200 ? `${e.value.slice(0, 64)}... (${Buffer.byteLength(e.value)} bytes)` : e.value,
      timestamp:
        typeof e.timestamp === 'number'
          ? e.timestamp > 1e12
            ? `+${e.timestamp - firstEventTs}ms`
            : `digits:${String(Math.trunc(Math.abs(e.timestamp))).length}`
          : e.timestamp,
    })),
  })),
};

const fixture = {
  name,
  spec,
  journal,
  tracerPrefix: `hc-${result.run}-`,
  flagsmith: { exposures: redact(fsData.exposures), results: redact(fsData.results), metrics: fsData.metrics },
  instance: fsData.instance ?? null,
  records: relRecords,
  patch: patchFile && existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : null,
  expect: { passed: result.passed, causes: result.causes.map((c) => c.id) },
};
const out = new URL(`./fixtures/${name}.json`, import.meta.url);
writeFileSync(out, `${JSON.stringify(fixture, null, 1)}\n`);
console.log(`wrote test/fixtures/${name}.json (passed=${result.passed}, causes=${fixture.expect.causes.join(',') || 'none'})`);
