// report.html: rendered from the recorded clean run, plus states derived from it.
// Checks that the page never shows a calendar date, never turns a missing value into a zero,
// draws pin/flag/hatch from verdict rows only, and stays under the size cap.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reportData, htmlReport, errorReport } from '../src/report-html.mjs';
import { resultFromFixture } from '../report/render.mjs';
import { layout, defaultMetric, TAU } from '../report/scene/geometry.mjs';
import { svgWheel } from '../report/svg.mjs';

const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/clean-run.json', import.meta.url), 'utf8'));
const DATE = /\d{4}-\d{2}-\d{2}/;
const MONTH = /\b(January|February|March|April|June|July|August|September|October|November|December)\b|\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+\d/;

function withTimestamps(fx) {
  // Timestamps are made at test time, so no date is written into this file.
  const now = new Date();
  const iso = now.toISOString();
  const bucket = `${iso.slice(0, 13)}:00:00+00:00`;
  const month = now.toLocaleString('en-GB', { month: 'long', day: 'numeric' });
  for (const k of ['exposures', 'results']) {
    fx.flagsmith[k].as_of = iso;
    fx.flagsmith[k].refresh_requested_at = iso;
    fx.flagsmith[k].last_error_at = null;
  }
  for (const p of fx.flagsmith.exposures.payload.timeseries.points) p.bucket = bucket;
  return {
    fx,
    extra: {
      timing: { boot: 32455, seed: 20839, drive: 2165395, settle: 4247, refresh: 66952, total: 2305493 },
      notes: [`Refreshed at ${iso} (${month}) by the run.`, 'The test command exited 1; its output is in C:\\work\\app\\.run\\headcount\\x\\tests.log.'],
      flagsmithVersion: '2.295.2',
    },
  };
}

test('report renders from a fixture with ISO timestamps and shows no date or month', () => {
  const { fx, extra } = withTimestamps(fixture());
  const data = reportData(resultFromFixture(fx, extra), { source: 'local' });
  const html = htmlReport(data);
  const json = JSON.stringify(data);
  for (const [name, text] of [['report.html', html], ['report-data.json', json]]) {
    assert.doesNotMatch(text, DATE, `${name} contains a calendar date`);
    assert.doesNotMatch(text, MONTH, `${name} contains a month name`);
    assert.ok(!text.includes('as_of'), `${name} contains as_of`);
  }
  assert.ok(!html.includes('C:\\work'), 'a local path leaked into the notes');
  assert.match(html, /38 min 25 s/);
});

test('report.html is one self-contained file under 1.5 MB', () => {
  const { fx, extra } = withTimestamps(fixture());
  const html = htmlReport(reportData(resultFromFixture(fx, extra)));
  const bytes = Buffer.byteLength(html);
  assert.ok(bytes < 1.5 * 1024 * 1024, `report.html is ${bytes} bytes`);
  // nothing fetched at run time: no external script, stylesheet or font URL
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|url\(https?:/);
  assert.match(html, /HeadcountWheel/);
});

test('clean run: every stripe glaze closes on its pin and every pin is capped pass', () => {
  const data = reportData(resultFromFixture(fixture()));
  const lay = layout(data, defaultMetric(data));
  assert.equal(lay.stripes.length, 4);
  for (const s of lay.stripes) {
    assert.equal(s.status, 'pass');
    assert.ok(Math.abs(s.sweep - s.pin) < 1e-9, `${s.label}: glaze ${s.sweep} vs pin ${s.pin}`);
    assert.ok(!s.hatches.some((h) => h.kind === 'short'));
  }
});

test('every number in the stripe labels is also selectable text in the tables', () => {
  const data = reportData(resultFromFixture(fixture()));
  const html = htmlReport(data);
  const tables = html.slice(html.indexOf('class="readings"'), html.indexOf('id="h-checks"'));
  for (const s of layout(data, defaultMetric(data)).stripes) {
    for (const n of s.label.match(/\d+(\.\d+)?/g) ?? []) assert.ok(tables.includes(`>${n}<`) || tables.includes(`>${n} `), `${n} from "${s.label}" is not in Readings or the results table`);
  }
});

test('the scene does not re-judge: a fail row with equal counts still raises a flag', () => {
  const data = reportData(resultFromFixture(fixture()));
  const row = data.rows.find((r) => r.id === 'exposures' && r.arm === 'control');
  row.status = 'fail';
  const lay = layout(data, defaultMetric(data));
  const s = lay.stripes.find((x) => x.arm === 'control' && x.kind === 'exposure');
  assert.equal(s.counted, s.sent);
  assert.equal(s.status, 'fail');
  assert.match(svgWheel(data), /class="hc-flag"/);
  // and the opposite: equal rows marked pass draw no flag
  row.status = 'pass';
  assert.doesNotMatch(svgWheel(data), /class="hc-flag"/);
});

test('results null: grey no-reading bands, never a zero glaze', () => {
  const fx = fixture();
  fx.flagsmith.results.payload = null;
  const data = reportData(resultFromFixture(fx));
  assert.equal(data.state, 'no-results');
  const lay = layout(data, defaultMetric(data));
  for (const s of lay.stripes.filter((x) => x.kind === 'conversion')) {
    assert.equal(s.noReading, true);
    assert.equal(s.sweep, 0);
    assert.deepEqual(s.hatches.map((h) => [h.kind, h.from, h.to]), [['none', 0, TAU]]);
    assert.match(s.label, /Flagsmith returned no results/);
  }
  const html = htmlReport(data);
  assert.match(html, /Flagsmith returned no results/);
  assert.match(html, /NO VERDICT/);
  assert.match(html, /no reading/);
  for (const r of data.results) assert.equal(r.value, null);
});

test('exposures null: exposure stripes read no reading and the tray is not drawn', () => {
  const fx = fixture();
  fx.flagsmith.exposures.payload = null;
  const data = reportData(resultFromFixture(fx));
  const lay = layout(data, defaultMetric(data));
  for (const s of lay.stripes.filter((x) => x.kind === 'exposure')) assert.equal(s.noReading, true);
  const svg = svgWheel(data);
  assert.doesNotMatch(svg, /<rect x="109"/);
  assert.match(htmlReport(data), /Flagsmith returned no exposures/);
});

test('error report: NO VERDICT shell with the hint and a bare platter', () => {
  const html = errorReport({ message: 'Flagsmith did not become healthy.', hint: 'docker compose -p headcount logs flagsmith', spec: fixture().spec, timing: { boot: 120000 } });
  assert.match(html, /NO VERDICT/);
  assert.match(html, /Headcount stopped before Flagsmith was asked to count/);
  assert.match(html, /stroke-dasharray/);
  assert.doesNotMatch(html, DATE);
});

test('recorded red run (event-name-case): FAIL, flags on the failing stripes, cause with file:line', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/event-name-case.json', import.meta.url), 'utf8'));
  const data = reportData(resultFromFixture(fx), { source: 'bench:event-name-case', benchTitle: 'Use camelCase for analytics event names' });
  assert.equal(data.state, 'fail');
  const lay = layout(data, defaultMetric(data));
  const failing = lay.stripes.filter((s) => s.status === 'fail');
  assert.ok(failing.length > 0);
  for (const s of failing) assert.ok(s.hatches.some((h) => h.kind === 'short'), `${s.label} has no shortfall hatch`);
  const html = htmlReport(data);
  assert.match(html, /FAIL/);
  assert.match(html, /\(simulated pull request\)/);
  assert.match(html, /class="hc-flag"/);
  if (data.causes.some((c) => c.location)) assert.match(html, /Copy path:line/);
  assert.doesNotMatch(html, DATE);
});
