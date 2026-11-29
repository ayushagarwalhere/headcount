// report.html: the verdict as one self-contained page (CSS, fonts, data, the SVG figure and the
// banding wheel script all inlined). It opens from a downloaded CI artifact with no network.
//
//   reportData(result, { source })  the whitelisted data the page draws (no timestamps)
//   htmlReport(data)                the page
//   errorReport(info)               the same shell when a run stopped before a verdict
//   writeHtmlReport(result)         writes report.html and report-data.json next to summary.md
//
// Read-only over the engine's `result`: nothing here judges. Pass, fail and every status come
// from verdict.rows; every number is one Flagsmith returned or one the tracer driver recorded.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { formatDuration } from './ui.mjs';
import { armHeadline, failingArms, metricVariants, CONTROL, SRM_UPSTREAM_NOTE } from './verdict.mjs';
import { primaryCause } from './causes.mjs';
import { markdownSummary } from './report.mjs';
import { tracerFacts } from './proxy.mjs';
import { readJournal } from './driver.mjs';
import { svgWheel } from '../report/svg.mjs';
import { layout, stripeNotes, defaultMetric, wheelMetrics } from '../report/scene/geometry.mjs';
import { dashboardSection, embeddable } from './dashboard-shot.mjs';
import { badgeState, BADGE_FILE, DOCS_URL as BADGE_DOCS } from './badge.mjs';

const ASSETS = new URL('../report/assets/', import.meta.url);
const UPSTREAM_SRM = 'https://github.com/Flagsmith/flagsmith/issues/8798';
const ISO = /\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?/g;
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec';
const MONTH_DAY = new RegExp(`\\b(?:\\d{1,2}\\s+(?:${MONTHS})\\.?(?:\\s+\\d{4})?|(?:${MONTHS})\\.?\\s+\\d{1,2}(?:,?\\s+\\d{4})?|(?:January|February|March|April|June|July|August|September|October|November|December)(?:\\s+\\d{4})?)\\b`, 'g');

// ---- data ------------------------------------------------------------------

/** Remove anything that looks like a calendar date or clock time from free text. */
export function stripDates(s) {
  return String(s ?? '')
    .replace(ISO, '(time removed)')
    .replace(MONTH_DAY, '(date removed)')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp]\.?[Mm]\.?)?\b/g, '(time removed)');
}

function tracerList(result) {
  const { paths = {}, spec } = result;
  let journal = [];
  let records = null;
  try {
    journal = paths.journal ? readJournal(paths.journal) : [];
    if (paths.records && existsSync(paths.records)) records = JSON.parse(readFileSync(paths.records, 'utf8'));
  } catch {
    // the proxy record is optional for the page; ticks just lose their tooltips' detail
  }
  if (result.journal) journal = result.journal;
  if (result.records) records = result.records;
  const prefix = `hc-${result.run}-`;
  const facts = records ? tracerFacts(records, { feature: spec.feature.name, tracerPrefix: result.tracerPrefix ?? prefix }) : new Map();
  const num = (id) => Number(String(id).split('-').pop()) || 0;
  return journal
    .map((j) => {
      const fx = facts.get(j.tracer);
      return {
        id: j.tracer,
        n: num(j.tracer),
        arm: j.arm ?? (j.provisional ? null : CONTROL),
        finished: !j.provisional,
        events: Object.fromEntries(Object.entries(j.events ?? {}).map(([k, v]) => [k, typeof v === 'number' ? v : Number(v?.count ?? 1)])),
        served: fx ? [...fx.servedVariants] : [],
        exposuresSent: fx ? fx.exposuresSent : null,
        eventsSent: fx ? fx.eventsSent : null,
        inExperiment: fx ? fx.inExperiment : null,
      };
    })
    .sort((a, b) => a.n - b.n);
}

function resultsTable(result) {
  const { verdict, metrics } = result;
  const payload = result.results?.payload ?? null;
  const exposuresNull = !result.exposures?.payload;
  const out = [];
  for (const arm of verdict.arms) {
    const a = verdict.perArm[arm.label];
    for (const m of metrics ?? []) {
      const stats = metricVariants(payload, m.id)?.[arm.key] ?? null;
      const metricBlock = (payload?.metrics ?? []).find((x) => x.metric_id === m.id) ?? null;
      const inf = metricBlock?.inference?.[arm.key] ?? null;
      const expected = a.metrics[m.name]?.expected ?? null;
      out.push({
        arm: arm.label,
        control: arm.key === CONTROL,
        metric: m.name,
        aggregation: m.aggregation,
        sent: a.sent.tracers,
        unfinished: a.sent.unfinished ?? 0,
        exposures: exposuresNull ? null : a.exposures,
        identities: stats ? stats.n : null,
        value: stats ? stats.sum : null,
        expected,
        rate: stats && stats.n && m.aggregation === 'occurrence' ? stats.sum / stats.n : null,
        mean: stats && stats.n && m.aggregation !== 'occurrence' ? stats.sum / stats.n : null,
        lift: inf?.lift ?? null,
        chance: inf?.chance_to_win ?? null,
        inference: payload ? (arm.key === CONTROL ? 'baseline' : inf ? 'ready' : 'collecting') : 'none',
        exposuresStatus: verdict.rows.find((r) => r.id === 'exposures' && r.arm === arm.label)?.status ?? null,
        valueStatus: verdict.rows.find((r) => r.id === 'conversions' && r.arm === arm.label && r.metric === m.name)?.status ?? null,
      });
    }
  }
  return out;
}

/** Bench case id when the run folder is .run/bench/<id>, as faults/bench.mjs writes it. */
function benchFrom(result) {
  const dir = result.paths?.summary ? dirname(result.paths.summary) : null;
  if (dir && basename(dirname(dir)) === 'bench') return basename(dir);
  return null;
}

export function reportData(result, { source, benchTitle } = {}) {
  const { verdict, spec } = result;
  const bench = source?.startsWith('bench:') ? source.slice(6) : benchFrom(result);
  const src = source ?? (bench ? `bench:${bench}` : process.env.GITHUB_ACTIONS === 'true' || process.env.GITLAB_CI === 'true' ? 'ci' : 'local');
  const resultsNull = !result.results?.payload;
  const exposuresNull = !result.exposures?.payload;
  const metrics = (result.metrics ?? []).map((m) => ({ id: m.id, name: m.name, event: m.event, aggregation: m.aggregation }));
  const t = result.timing ?? {};
  const data = {
    schema: 1,
    run: result.run,
    passed: !!verdict.passed,
    state: resultsNull ? 'no-results' : verdict.passed ? 'pass' : 'fail',
    source: src,
    benchTitle: benchTitle ?? null,
    flagsmithVersion: result.flagsmithVersion ?? null,
    experiment: { name: spec.experiment.name },
    feature: { name: spec.feature.name },
    metrics,
    resultsNull,
    exposuresNull,
    arms: verdict.arms.map((arm) => {
      const a = verdict.perArm[arm.label];
      return {
        key: arm.key,
        label: arm.label,
        unkeyed: !!arm.unkeyed,
        others: a.others ?? 0,
        sent: { tracers: a.sent.tracers ?? 0, unfinished: a.sent.unfinished ?? 0 },
        exposures: exposuresNull ? null : a.exposures,
        metrics: Object.fromEntries(
          Object.entries(a.metrics).map(([name, m]) => [name, { expected: m.expected, counted: resultsNull ? null : m.counted, n: resultsNull ? null : m.n }]),
        ),
      };
    }),
    rows: verdict.rows.map((r) => ({ id: r.id, arm: r.arm, metric: r.metric ?? null, event: r.event ?? null, status: r.status, expected: r.expected ?? null, counted: r.counted ?? null, text: stripDates(r.text) })),
    quarantined: verdict.quarantined ?? null,
    quarantinedNames: (result.instance?.quarantined ?? []).map((q) => ({ id: q.identifier, variants: q.variants })),
    srm: verdict.srm ?? null,
    causes: (result.causes ?? []).map((c) => ({
      id: c.id,
      title: stripDates(c.title),
      because: stripDates(c.because),
      location: c.location ? { file: c.location.file, line: c.location.line, text: stripDates(String(c.location.text ?? '').slice(0, 160)) } : null,
    })),
    primaryCause: primaryCause(result.causes ?? [])?.id ?? null,
    failing: failingArms(verdict),
    headlines: Object.fromEntries(verdict.arms.map((a) => [a.label, armHeadline(verdict, a.label)])),
    // The experiment's own state as Flagsmith returned it (src/flagsmith-state.mjs).
    flagsmithSays: result.flagsmith?.sentence ? stripDates(result.flagsmith.sentence) : null,
    impact: result.impact?.lines?.length ? { lines: result.impact.lines.map((l) => l.line), footnote: result.impact.footnote } : null,
    results: resultsTable(result),
    timing: { boot: t.boot ?? null, seed: t.seed ?? null, drive: t.drive ?? null, settle: t.settle ?? null, refresh: t.refresh ?? null, total: t.total ?? null },
    notes: (result.notes ?? []).map((n) => stripDates(relativeNote(n))),
    tracers: tracerList(result),
    markdown: stripDates(markdownSummary(result)),
    dashboard: result.dashboard ? { status: result.dashboard.status, files: result.dashboard.files ?? [], note: result.dashboard.note ? stripDates(result.dashboard.note) : null } : null,
  };
  return data;
}

// A note may name a log file by absolute path; the page keeps only the file name.
function relativeNote(n) {
  return String(n).replace(/\S*[\\/]([^\\/\s]+?\.(?:log|jsonl|json|md))/g, '$1');
}

// ---- page ------------------------------------------------------------------

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const isInt = (x) => Number.isInteger(x) || Math.abs(x - Math.round(x)) < 1e-9;
const num = (x) => (x == null ? '' : isInt(x) ? String(Math.round(x)) : x.toFixed(2));
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const signed = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`;
const NOREAD = '<span class="noread" title="Flagsmith did not return this value">no reading</span>';

let assetCache = null;
function assets() {
  if (assetCache) return assetCache;
  const read = (f) => readFileSync(new URL(f, ASSETS));
  const b64 = (f) => (existsSync(new URL(f, ASSETS)) ? read(f).toString('base64') : '');
  assetCache = {
    css: readFileSync(new URL('../report/report.css', import.meta.url), 'utf8'),
    next: b64('fonts/atkinson-next.woff2'),
    mono: b64('fonts/atkinson-mono.woff2'),
    script: existsSync(new URL('wheel.iife.js', ASSETS)) ? read('wheel.iife.js').toString('utf8') : '',
  };
  return assetCache;
}

export function fontFaces() {
  const a = assets();
  const face = (fam, data, w) =>
    data ? `@font-face{font-family:'${fam}';src:url(data:font/woff2;base64,${data}) format('woff2');font-weight:${w};font-display:swap;}` : '';
  return face('Atkinson Hyperlegible Next', a.next, '400 700') + face('Atkinson Hyperlegible Mono', a.mono, '400 600');
}

/** Inline JSON safely inside a <script> element. */
export function jsonScript(id, value) {
  const s = JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<script type="application/json" id="${id}">${s}</script>`;
}

export function cone(state) {
  // Pyrometric witness cone: standing = not reached (FAIL), slumped = reached (PASS).
  if (state === 'pass')
    return '<svg class="cone" viewBox="0 0 28 28" aria-hidden="true"><rect x="3" y="23" width="22" height="3" fill="currentColor"/><path d="M8 23 L12 23 C13 16 17 11 24 11 L24 8.6 C15 8.6 9.5 14 8 23 Z" fill="currentColor"/></svg>';
  if (state === 'fail')
    return '<svg class="cone" viewBox="0 0 28 28" aria-hidden="true"><rect x="3" y="23" width="22" height="3" fill="currentColor"/><path d="M10 23 L15.4 2.5 L18 23 Z" fill="currentColor"/></svg>';
  return '<svg class="cone" viewBox="0 0 28 28" aria-hidden="true"><rect x="3.5" y="23.5" width="21" height="2" fill="none" stroke="currentColor"/><path d="M10.5 23 L15.4 3.5 L17.5 23 Z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
}

function provenance(d) {
  const v = d.flagsmithVersion ? `open-source Flagsmith ${esc(d.flagsmithVersion)}` : 'open-source Flagsmith';
  if (d.source?.startsWith('bench:')) {
    const t = d.benchTitle ?? d.source.slice(6);
    return `Lab benchmark · planted fault: ${esc(t)} (simulated pull request)`;
  }
  if (d.source === 'ci') return `CI run · ${v} booted${d.run ? ` for run <span class="mono">${esc(d.run)}</span>` : ""}`;
  return `Local run · ${v} booted${d.run ? ` for run <span class="mono">${esc(d.run)}</span>` : ""}`;
}

function strip(d) {
  return `<header class="strip">
  <p class="strip-id"><span class="caps">Headcount</span><span class="sep" aria-hidden="true">·</span><span class="exp">${esc(d.experiment.name)}</span><span class="sep" aria-hidden="true">·</span><span class="flagword">flag</span> <code class="chip">${esc(d.feature.name)}</code></p>
  <p class="prov">${provenance(d)}</p>
</header>
<p class="honesty">Tracer identities are synthetic. Every count below was returned by that Flagsmith instance's exposures and results endpoints.${d.source?.startsWith('bench:') ? ' This run is part of the planted-fault benchmark on the Kiln &amp; Co. sample.' : ''}</p>`;
}

function verdictBlock(d) {
  const state = d.state === 'no-results' || d.state === 'error' ? 'none' : d.state;
  const word = state === 'pass' ? 'PASS' : state === 'fail' ? 'FAIL' : 'NO VERDICT';
  let h1;
  let sub = '';
  let cause = '';
  if (d.state === 'error') {
    h1 = esc(d.error?.message ?? 'Headcount stopped before a verdict.');
    sub = d.error?.hint ? `<p class="next"><span class="caps">Next</span> <code class="chip">${esc(d.error.hint)}</code></p>` : '';
  } else if (d.state === 'no-results') {
    h1 = 'Flagsmith returned no results for the experiment.';
    sub = `<p class="sub">${esc(d.rows.find((r) => r.id === 'results')?.text ?? '')}</p>`;
  } else if (d.state === 'pass') {
    h1 = 'Every arm is still counted.';
    const m = d.metrics.filter((x) => d.arms.some((a) => a.metrics[x.name]?.expected != null));
    sub = `<p class="sub">${d.arms
      .map((a, i) => {
        const parts =
          i === 0
            ? [`${num(a.exposures)} exposures counted of ${a.sent.tracers} sent`, ...m.map((x) => `${num(a.metrics[x.name].counted)} of ${num(a.metrics[x.name].expected)} ${esc(x.name)} counted`)]
            : [`${num(a.exposures)} of ${a.sent.tracers}`, ...m.map((x) => `${num(a.metrics[x.name].counted)} of ${num(a.metrics[x.name].expected)}`)];
        return `<span class="mono">${esc(a.label)}</span>: ${parts.join(', ')}.`;
      })
      .join(' ')}</p>`;
  } else {
    const first = d.failing[0];
    const failRow = d.rows.find((r) => r.status === 'fail');
    h1 = esc(first ? d.headlines[first] : failRow ? `${failRow.id}: ${failRow.text}.` : 'An arm is not counted.');
    if (d.failing.length > 1) sub = `<p class="sub">${d.failing.slice(1).map((a) => esc(d.headlines[a])).join(' ')}</p>`;
    const c = d.causes.find((x) => x.id === d.primaryCause) ?? d.causes[0];
    if (c) {
      cause = `<p class="cause"><strong>${esc(c.title)}.</strong> ${esc(c.because)}</p>`;
      if (c.location) {
        cause += `<p class="loc"><code class="chip loc-path">${esc(c.location.file)}:${esc(c.location.line)}</code> <code class="loc-line">${esc(c.location.text)}</code> <button type="button" class="btn btn-quiet" data-copy="${esc(`${c.location.file}:${c.location.line}`)}">Copy path:line</button></p>`;
      }
    } else {
      cause = `<p class="cause">No cause from Flagsmith's troubleshooting list matched the evidence. The proxy record is in <code class="chip">proxy-records.json</code> beside this file.</p>`;
    }
    if (d.impact?.lines?.length) cause += `${d.impact.lines.map((l) => `<p class="cause"><strong>Impact in users.</strong> ${esc(l)}</p>`).join('')}<p class="sub">${esc(d.impact.footnote)}</p>`;
  }
  return `<section class="verdict" data-state="${state}" aria-labelledby="hc-h1">
  <div class="verdict-top">
    <p class="stamp stamp-${state}">${cone(state)}<span>${word}</span></p>
    ${d.markdown ? '<button type="button" class="btn" id="hc-copy-md">Copy as Markdown</button>' : ''}
  </div>
  <h1 id="hc-h1">${h1}</h1>
  ${sub}
  ${d.flagsmithSays ? `<p class="sub flagsmith-says"><strong>Flagsmith says:</strong>${esc(d.flagsmithSays.replace(/^Flagsmith says:/, ''))}</p>` : ''}
  ${cause}
</section>`;
}

function readings(d) {
  const metric = defaultMetric(d);
  const lay = layout(d, metric);
  const blocks = d.arms.map((a, ai) => {
    const row = (id, metric) => d.rows.find((r) => r.id === id && r.arm === a.label && (metric == null || r.metric === metric));
    const statuses = d.rows.filter((r) => r.arm === a.label).map((r) => r.status);
    const st = d.state === 'error' ? null : statuses.includes('fail') ? 'fail' : statuses.length ? 'pass' : null;
    const lines = [];
    lines.push(['Tracers sent', num(a.sent.tracers), null]);
    if (a.sent.unfinished) lines.push(['Unfinished journeys', `+${a.sent.unfinished}`, null, 'quiet']);
    if (a.others) lines.push(['Exposed identities that are not tracers', `+${a.others}`, null, 'quiet']);
    const ex = row('exposures');
    lines.push(['Exposures counted', d.exposuresNull ? null : num(a.exposures), ex?.status === 'fail' ? `${num(a.exposures)}, does not match ${num(a.sent.tracers)} sent` : null]);
    for (const m of d.metrics) {
      const am = a.metrics[m.name];
      if (!am) continue;
      if (am.expected != null) lines.push([`${m.name} fired`, num(am.expected), null]);
      const cr = row('conversions', m.name);
      const label = am.expected == null ? `${m.name} (mean, not asserted)` : `${m.name} counted`;
      const val = d.resultsNull ? null : am.expected == null ? (am.n ? num(am.counted / am.n) : null) : num(am.counted);
      lines.push([label, val, cr?.status === 'fail' ? `${val}, does not match ${num(am.expected)} fired` : null]);
    }
    const stripes = lay.stripes.filter((s) => s.armIndex === ai).map((s) => s.index);
    return `<div class="rd-arm" data-arm="${esc(a.label)}" data-stripes="${stripes.join(' ')}">
  <h3 class="rd-head"><span class="mono">${esc(a.label)}</span>${a.unkeyed ? ' <em>(variation with no key)</em>' : ''}${st ? `<span class="word word-${st}">${st.toUpperCase()}</span>` : ''}</h3>
  <dl>${lines
    .map(
      ([k, v, bad, cls]) =>
        `<div class="rd-row${cls ? ` ${cls}` : ''}${bad ? ' bad' : ''}"><dt>${esc(k)}</dt><dd${bad ? ` aria-label="${esc(bad)}"` : ''}>${v == null ? NOREAD : `${esc(v)}${bad ? ' <span class="ne" aria-hidden="true">≠</span>' : ''}`}</dd></div>`,
    )
    .join('')}</dl>
</div>`;
  });
  const q = d.quarantined;
  const qText =
    q == null
      ? `<dd>${NOREAD}</dd>`
      : `<dd>${q}</dd>`;
  const names = d.quarantinedNames.length
    ? `<ul class="qnames">${d.quarantinedNames.map((x) => `<li><span class="mono">${esc(x.id)}</span> saw ${x.variants.map((v) => esc(v || '(no key)')).join(' and ')}</li>`).join('')}</ul>`
    : q > 0
      ? '<p class="quiet">identity not named by the API</p>'
      : '';
  return `<div class="readings">
  <h2 class="caps-h">Readings</h2>
  ${blocks.join('\n')}
  <div class="rd-arm rd-q"><dl><div class="rd-row"><dt>Quarantined</dt>${qText}</div></dl><p class="quiet">${q == null ? 'Flagsmith returned no exposures, so the tray is not drawn.' : q === 0 ? 'Tray empty: no tracer was served more than one arm.' : 'Chips in the tray: tracers served more than one arm.'}</p>${names}</div>
</div>`;
}

function stripeList(d, metric) {
  const lay = layout(d, metric);
  const items = lay.stripes
    .map((s) => {
      const notes = stripeNotes(s);
      return `<li data-stripe="${s.index}"><span class="n">${s.index + 1}</span><span class="t">${esc(s.label)}${s.rowText && (s.zeroSent || s.status === 'fail') && !s.label.includes(s.rowText) ? `<span class="why">${esc(s.rowText)}</span>` : ''}${notes.map((x) => `<span class="why${/not counted/.test(x) ? ' why-fail' : ''}">${esc(x)}</span>`).join('')}</span></li>`;
    })
    .join('');
  const more = lay.more ? `<p class="quiet">${lay.more} more arms: see Flagsmith's results table below.</p>` : '';
  return `<ol class="stripes" id="hc-stripes">${items}</ol>${more}`;
}

function instrument(d) {
  const metric = defaultMetric(d);
  const lay = layout(d, metric);
  const options = wheelMetrics(d);
  const label = `Banding wheel: ${d.arms.length} ${d.arms.length === 1 ? 'arm' : 'arms'}. Incised scale is tracers sent by Headcount; glaze is what Flagsmith counted.`;
  return `<section class="instrument" aria-label="Banding wheel and readings">
  <div class="inst-fig">
    <figure class="wheel" id="hc-wheel">
      <div class="wheel-stage" role="group" tabindex="0" aria-roledescription="instrument" aria-label="${esc(label)}" aria-describedby="hc-keys">
        <div class="wheel-svg" id="hc-svg-wrap">${svgWheel(d, { metric, id: 'hc-svg' })}</div>
        <div class="wheel-labels" aria-hidden="true"></div>
        <div class="wheel-tip" role="presentation" hidden></div>
      </div>
      <figcaption class="sr" id="hc-keys">Up and Down move between stripes, Left and Right move one tick, Shift moves ten, Home and End jump to the first tick and the pin, P toggles plan and elevation, R replays.</figcaption>
    </figure>
    <div class="controls" data-js-only>
      <div class="seg" role="group" aria-label="View">
        <button type="button" class="btn btn-seg" data-view="plan" aria-pressed="false">Plan</button><button type="button" class="btn btn-seg" data-view="elev" aria-pressed="true">Elevation</button>
      </div>
      <button type="button" class="btn" id="hc-replay">Replay</button>
      ${options.length > 1 ? `<label class="sel">Metric on the wheel <select id="hc-metric">${options.map((m) => `<option${m.name === metric ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>` : options.length ? `<p class="sel">Metric on the wheel <span class="mono">${esc(options[0].name)}</span></p>` : ''}
    </div>
    <div id="hc-stripe-list">${stripeList(d, metric)}</div>
    <ul class="legend">
      <li><svg viewBox="0 0 24 10" aria-hidden="true"><path d="M2 1v8M6 1v8M10 1v8M14 1v8M18 1v8M22 1v8" stroke="#766D60" stroke-width="1.4"/></svg>Incised: sent by Headcount</li>
      <li><svg viewBox="0 0 24 10" aria-hidden="true"><rect x="1" y="2" width="22" height="6" fill="#2B1F18"/></svg>Glaze: counted by Flagsmith</li>
      <li><svg viewBox="0 0 24 10" aria-hidden="true"><circle cx="12" cy="5" r="4" fill="#3F7A5C" stroke="#2B2825"/></svg>Pin: what was sent; green cap when the check passed</li>
      <li><svg viewBox="0 0 24 10" aria-hidden="true"><defs><pattern id="lg-r" width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.4" height="3" fill="#B3361F"/></pattern><pattern id="lg-g" width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.2" height="3" fill="#766D60" fill-opacity=".6"/></pattern></defs><rect x="1" y="1" width="10" height="8" fill="url(#lg-r)"/><rect x="13" y="1" width="10" height="8" fill="url(#lg-g)"/></svg>Red hatch: sent, not counted. Grey hatch: unfinished, or no reading</li>
      ${lay.thinned ? '<li>1 tick = 10 tracers</li>' : ''}
    </ul>
    <p class="quiet per-arm">Flagsmith reports counts per arm, not per tracer.</p>
    <p class="quiet static-note">Static view.</p>
  </div>
  ${readings(d)}
</section>`;
}

function resultsSection(d) {
  const foot = '<a href="#fn-synth" class="fn" aria-label="footnote">*</a>';
  const cell = (r, key) => {
    switch (key) {
      case 'exposures':
        if (r.exposures == null) return NOREAD;
        return r.exposuresStatus === 'fail' ? bad(num(r.exposures), `${num(r.exposures)}, does not match ${num(r.sent)} sent`) : num(r.exposures);
      case 'identities':
        return r.identities == null ? NOREAD : num(r.identities);
      case 'value':
        if (r.value == null) return NOREAD;
        return r.valueStatus === 'fail' ? bad(num(r.value), `${num(r.value)}, does not match ${num(r.expected)} fired`) : num(r.value);
      case 'expected':
        return r.expected == null ? '<span class="quiet">not asserted</span>' : num(r.expected);
      case 'rate':
        return r.rate != null ? pct(r.rate) : r.mean != null ? `${num(r.mean)} mean` : r.identities == null ? NOREAD : '';
      case 'lift':
        return r.inference === 'baseline' ? '<span class="quiet">baseline</span>' : r.inference === 'none' ? NOREAD : r.lift == null ? '<span class="quiet">Collecting data</span>' : signed(r.lift);
      case 'chance':
        return r.inference === 'baseline' ? '<span class="quiet">baseline</span>' : r.inference === 'none' ? NOREAD : r.chance == null ? '<span class="quiet">Collecting data</span>' : pct(r.chance);
      default:
        return esc(r[key]);
    }
  };
  const bad = (v, label) => `<span class="badv" aria-label="${esc(label)}">${esc(v)} <span aria-hidden="true">≠</span></span>`;
  const cols = [
    ['arm', 'Arm', 'l'],
    ['sent', 'Tracers sent'],
    ['exposures', 'Exposures counted'],
    ['metric', 'Metric', 'l'],
    ['identities', 'Identities in results'],
    ['value', 'Metric value'],
    ['expected', 'Tests fired'],
    ['rate', 'Rate'],
    ['lift', `Lift${foot}`],
    ['chance', `Chance to win${foot}`],
  ];
  const lay = layout(d, defaultMetric(d));
  const stripesFor = (r) =>
    lay.stripes
      .filter((s) => s.arm === r.arm && (s.kind === 'exposure' || s.metric === r.metric))
      .map((s) => s.index)
      .join(' ');
  const table = `<div class="tbl-wrap"><table class="results">
  <thead><tr>${cols.map(([, h, a]) => `<th scope="col" class="${a === 'l' ? 'l' : 'r'}">${h}</th>`).join('')}</tr></thead>
  <tbody>${d.results
    .map((r) => `<tr data-arm="${esc(r.arm)}" data-stripes="${stripesFor(r)}" tabindex="-1">${cols.map(([k, , a]) => `<td class="${a === 'l' ? 'l' : 'r'}">${k === 'arm' ? `<span class="mono">${esc(r.arm)}</span>` : cell(r, k)}</td>`).join('')}</tr>`)
    .join('')}</tbody>
</table></div>`;
  const dls = `<div class="results-dl">${d.results
    .map(
      (r) => `<dl class="rdl" data-arm="${esc(r.arm)}" data-stripes="${stripesFor(r)}"><div class="rdl-h"><span class="mono">${esc(r.arm)}</span> · ${esc(r.metric)}</div>${cols
        .slice(1)
        .filter(([k]) => k !== 'metric')
        .map(([k, h]) => `<div class="rd-row"><dt>${h}</dt><dd>${cell(r, k)}</dd></div>`)
        .join('')}</dl>`,
    )
    .join('')}</div>`;
  return `<section class="sect" aria-labelledby="h-results">
  <h2 id="h-results" class="caps-h">Flagsmith's results</h2>
  ${d.resultsNull ? '<p class="noread-line">Flagsmith returned no results, so every value it would have returned reads "no reading".</p>' : ''}
  ${table}${dls}
  <p class="quiet" id="fn-synth">* Synthetic tracers: lift and chance to win describe tracer traffic, not your customers.</p>
</section>`;
}

function checksSection(d) {
  const rows = d.rows
    .map((r) => {
      const info = r.id === 'sample-ratio';
      let text = esc(r.text);
      if (info && r.text.includes(SRM_UPSTREAM_NOTE)) text = esc(r.text).replace('Flagsmith/flagsmith#8798', `<a href="${UPSTREAM_SRM}">Flagsmith/flagsmith#8798</a>`);
      return `<li class="ck ck-${r.status}"><span class="word word-${r.status}">${r.status.toUpperCase()}</span><span class="ck-id mono">${esc(r.id)}${r.metric ? ` (${esc(r.metric)})` : ''}</span><span class="ck-arm mono">${esc(r.arm)}</span><span class="ck-text">${text}</span></li>`;
    })
    .join('');
  return `<section class="sect" aria-labelledby="h-checks">
  <h2 id="h-checks" class="caps-h">Checks</h2>
  <ul class="checks">${rows}</ul>
</section>`;
}

const PHASES = [
  ['boot', 'boot'],
  ['seed', 'seed'],
  ['drive', 'tracers'],
  ['settle', 'settle'],
  ['refresh', 'refresh'],
];

export function runTime(timing, { errored = false } = {}) {
  const t = timing ?? {};
  const have = PHASES.filter(([k]) => t[k] != null);
  const sum = have.reduce((n, [k]) => n + t[k], 0);
  const bar = sum
    ? `<div class="tbar" aria-hidden="true">${have.map(([k], i) => `<span class="seg-${i}" style="flex-grow:${t[k]}"></span>`).join('')}</div>`
    : '';
  const total = t.total != null ? `<p class="total"><span class="mono">${esc(formatDuration(t.total))}</span> boot to verdict</p>` : errored ? '<p class="total">Stopped before a verdict.</p>' : '<p class="total">Run time was not recorded.</p>';
  const list = have.length
    ? `<ul class="tlist">${have.map(([k, label], i) => `<li><i class="key seg-${i}" aria-hidden="true"></i>${label} <span class="mono">${esc(formatDuration(t[k]))}</span></li>`).join('')}</ul>`
    : '';
  return `<section class="sect" aria-labelledby="h-time">
  <h2 id="h-time" class="caps-h">Run time</h2>
  ${total}${bar}${list}
</section>`;
}

function notesSection(d) {
  if (!d.notes?.length) return '';
  return `<section class="sect" aria-labelledby="h-notes"><h2 id="h-notes" class="caps-h">Notes</h2>${d.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}</section>`;
}

function footer(d) {
  const v = d.flagsmithVersion ? ` ${esc(d.flagsmithVersion)}` : '';
  if (d.state === 'error') return '<footer class="foot"><p>Headcount stopped before Flagsmith was asked to count, so this page holds no count. Tracer identities are synthetic.</p>' + badgeLine(d) + '</footer>';
  return `<footer class="foot"><p>Every number on this page was returned by open-source Flagsmith${v} booted for run <span class="mono">${esc(d.run)}</span>, or recorded by Headcount's tracer driver. Tracer identities <span class="mono">hc-${esc(d.run)}-‹n›</span> are synthetic.</p>${badgeLine(d)}</footer>`;
}

// Points at badge.svg beside the page: the same verdict as a badge for a README.
function badgeLine(d) {
  const message = badgeState(d.state === 'error' ? null : d).message;
  return `<p class="badge-line">Badge: <a href="${BADGE_FILE}">${BADGE_FILE}</a> beside this page reads <span class="mono">${esc(message)}</span>. <a href="${BADGE_DOCS}">Publish it from main</a> to show it in a README.</p>`;
}

export function pageShell({ title, body, data, extraCss = '' }) {
  const a = assets();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)}</title>
<style>${fontFaces()}${a.css}${extraCss}</style>
<script>(function(){var q=new URLSearchParams(location.search),t=q.get('theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t;document.documentElement.classList.add('js');})();</script>
</head>
<body>
${body}
${data ? jsonScript('hc-data', data) : ''}
${a.script && data ? `<script>${a.script.replace(/<\/script/gi, '<\\/script')}</script>\n<script>HeadcountWheel.page(document.getElementById('hc-wheel'), JSON.parse(document.getElementById('hc-data').textContent));</script>` : ''}
</body>
</html>
`;
}

export function htmlReport(d, { shotSrc = null } = {}) {
  const word = d.state === 'pass' ? 'PASS' : d.state === 'fail' ? 'FAIL' : 'NO VERDICT';
  const body = `<div class="page" data-state="${esc(d.state)}">
${strip(d)}
<main>
${verdictBlock(d)}
${instrument(d)}
${resultsSection(d)}
${dashboardSection(d.dashboard, { src: shotSrc })}
${checksSection(d)}
${runTime(d.timing)}
${notesSection(d)}
</main>
${footer(d)}
<p class="sr" aria-live="polite" id="hc-live"></p>
</div>`;
  return pageShell({ title: `${word} · ${d.experiment.name} · Headcount`, body, data: d });
}

/**
 * The report shell for a run that stopped before Flagsmith was asked to count.
 * info: { message, hint, run, spec, timing, flagsmithVersion, source }
 */
export function errorReport(info) {
  const spec = info.spec ?? { experiment: { name: 'experiment' }, feature: { name: '', variations: [] }, metrics: [] };
  const arms = [{ key: CONTROL, label: CONTROL, unkeyed: false }, ...(spec.feature.variations ?? []).map((v) => ({ key: v.key ?? null, label: v.key ?? '(variation with no key)', unkeyed: !v.key }))];
  const metrics = (spec.metrics ?? []).map((m, i) => ({ id: m.id ?? i + 1, name: m.name, event: m.event, aggregation: m.aggregation }));
  const d = {
    schema: 1,
    run: info.run ?? '',
    passed: false,
    state: 'error',
    source: info.source ?? 'local',
    flagsmithVersion: info.flagsmithVersion ?? null,
    experiment: { name: spec.experiment.name },
    feature: { name: spec.feature.name },
    metrics,
    resultsNull: true,
    exposuresNull: true,
    arms: arms.map((a) => ({ ...a, sent: { tracers: 0, unfinished: 0 }, exposures: null, metrics: Object.fromEntries(metrics.map((m) => [m.name, { expected: null, counted: null, n: null }])) })),
    rows: [],
    quarantined: null,
    quarantinedNames: [],
    causes: [],
    failing: [],
    headlines: {},
    results: [],
    timing: info.timing ?? {},
    notes: (info.notes ?? []).map(stripDates),
    tracers: [],
    markdown: null,
    error: { message: stripDates(info.message), hint: info.hint ? stripDates(info.hint) : null },
  };
  const body = `<div class="page" data-state="error">
${strip(d)}
<main>
${verdictBlock(d)}
<section class="instrument" aria-label="Banding wheel">
  <div class="inst-fig">
    <figure class="wheel" id="hc-wheel"><div class="wheel-stage"><div class="wheel-svg">${svgWheel(d, { id: 'hc-svg', title: 'Bare platter: one dashed outline per arm in the experiment file. Nothing was counted.' })}</div></div>
    <figcaption class="cap">Headcount stopped before Flagsmith was asked to count.</figcaption></figure>
    <ol class="stripes">${arms.map((a, i) => `<li><span class="n">${i + 1}</span><span class="t"><span class="mono">${esc(a.label)}</span>: not counted</span></li>`).join('')}</ol>
  </div>
  <div class="readings"><h2 class="caps-h">Readings</h2><p class="quiet">No reading: Flagsmith was never asked to count.</p></div>
</section>
${runTime(d.timing, { errored: true })}
${notesSection(d)}
</main>
${footer(d)}
</div>`;
  return pageShell({ title: `NO VERDICT · ${d.experiment.name} · Headcount`, body, data: null });
}

/** Write report.html and report-data.json beside summary.md. Returns the report path. */
export function writeHtmlReport(result, opts = {}) {
  const dir = opts.dir ?? (result.paths?.summary ? dirname(result.paths.summary) : null);
  if (!dir) return null;
  const data = reportData(result, opts);
  const html = htmlReport(data, { shotSrc: data.dashboard?.status === 'captured' ? embeddable(dir) : null });
  writeFileSync(join(dir, 'report-data.json'), `${JSON.stringify(data, null, 1)}\n`);
  writeFileSync(join(dir, 'report.html'), html);
  return join(dir, 'report.html');
}
