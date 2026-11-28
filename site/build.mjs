// Build the Headcount landing page into one self-contained file: site/index.html.
//
//   node site/build.mjs
//
// Inlines the report's CSS and fonts, the banding wheel bundle and every case in site/data/.
// No number on the page is typed here: each comes from site/data/ (written by data.mjs from
// recorded benchmark runs), from action.yml, or from the sample's committed experiment file.

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageShell, cone, jsonScript } from '../action/src/report-html.mjs';
import { formatDuration } from '../action/src/ui.mjs';
import { svgWheel, svgMicroDial } from '../action/report/svg.mjs';
import { FAULTS } from '../sample-app/faults/faults.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const read = (p) => readFileSync(join(here, p), 'utf8');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---- inputs ----
const argData = process.argv.indexOf('--data');
const outFile = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : join(here, 'index.html');
const dataDir = argData > 0 ? process.argv[argData + 1] : join(here, 'data');
const bench = existsSync(join(dataDir, 'bench.json')) ? JSON.parse(readFileSync(join(dataDir, 'bench.json'), 'utf8')) : { rows: [], summary: [], faults: FAULTS };
const cases = {};
const lintBench = existsSync(join(dataDir, 'lint-bench.json')) ? JSON.parse(readFileSync(join(dataDir, 'lint-bench.json'), 'utf8')) : null;
if (existsSync(dataDir)) for (const f of readdirSync(dataDir)) if (f.endsWith('.json') && f !== 'bench.json' && f !== 'lint-bench.json') cases[f.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(dataDir, f), "utf8"));
const spec = JSON.parse(readFileSync(join(here, '..', 'sample-app', '.headcount', 'experiment.json'), 'utf8'));
const actionYml = readFileSync(join(here, '..', 'action', 'action.yml'), 'utf8');
const flagsmithTag = (readFileSync(join(here, '..', 'action', 'src', 'boot.mjs'), 'utf8').match(/FLAGSMITH_TAG\s*=\s*'([^']+)'/) ?? [])[1] ?? null;

function actionInputs(yml) {
  const block = yml.split(/\r?\n(?=\S)/).find((b) => b.startsWith('inputs:')) ?? '';
  const out = [];
  let cur = null;
  for (const line of block.split(/\r?\n/).slice(1)) {
    const name = line.match(/^ {2}([a-z-]+):\s*$/);
    if (name) { cur = { name: name[1], description: '', default: null }; out.push(cur); continue; }
    const kv = line.match(/^ {4}(description|default|required):\s*(.*)$/);
    if (kv && cur) {
      let v = kv[2].trim();
      if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
      else if (/^".*"$/.test(v)) v = v.slice(1, -1);
      cur[kv[1]] = v;
    }
  }
  return out;
}
const inputs = actionInputs(actionYml);
const minPerArm = inputs.find((i) => i.name === 'min-per-arm')?.default ?? null;

// ---- the cold platter for the empty state: arms from the committed experiment file ----
const coldData = {
  state: 'cold',
  run: 'none',
  metrics: (spec.metrics ?? []).map((m, i) => ({ id: i + 1, name: m.name, event: m.event, aggregation: m.aggregation })),
  arms: [{ key: 'control', label: 'control' }, ...(spec.feature.variations ?? []).map((v) => ({ key: v.key, label: v.key ?? '(variation with no key)', unkeyed: !v.key }))].map((a) => ({ ...a, sent: { tracers: 0, unfinished: 0 }, exposures: null, metrics: {} })),
  rows: [],
  exposuresNull: true,
};

const allCases = [
  { id: 'unchanged', title: 'No change (baseline)', cause: null },
  { id: 'unchanged-http', title: 'No change (baseline), checkout API', cause: null },
  ...FAULTS,
];
const rowOf = (id) => bench.rows.find((r) => r.id === id) ?? null;
const recorded = (id) => !!cases[id];
const defaultCase = recorded('event-name-case') ? 'event-name-case' : recorded('unchanged') ? 'unchanged' : null;
const faultsRecorded = FAULTS.filter((f) => f.cause && rowOf(f.id) && (rowOf(f.id).headcountExit === 0 || rowOf(f.id).headcountExit === 1)).length;
const faultsTotal = FAULTS.filter((f) => f.cause).length;

function verdictWord(r) {
  if (!r) return 'not run yet';
  if (r.headcountExit === 1) return 'Fails the PR';
  if (r.headcountExit === 0) return 'Passes';
  return `Error (exit ${r.headcountExit})`;
}
function captionFor(id) {
  const c = allCases.find((x) => x.id === id);
  const r = rowOf(id);
  const d = cases[id];
  const lines = [];
  if (!d) return { state: 'none', html: `<p class="dc-title">${esc(c?.title ?? id)}</p><p class="quiet">No run recorded yet for this case.</p>` };
  const state = d.state === 'pass' ? 'pass' : d.state === 'fail' ? 'fail' : 'none';
  const word = state === 'pass' ? 'PASS' : state === 'fail' ? 'FAIL' : 'NO VERDICT';
  const head = state === 'fail' ? d.headlines[d.failing[0]] : 'Every arm is still counted.';
  lines.push(`<p class="dc-stamp stamp stamp-${state}">${cone(state)}<span>${word}</span></p>`);
  lines.push(`<p class="dc-head">${esc(head)}</p>`);
  const cause = d.causes.find((x) => x.id === d.primaryCause) ?? d.causes[0];
  if (cause) lines.push(`<p class="dc-cause"><span class="caps">Cause</span> ${esc(cause.title)}${cause.location ? ` <code class="chip">${esc(cause.location.file)}:${esc(cause.location.line)}</code>` : ''}</p>`);
  if (r) {
    lines.push(`<dl class="dc-facts"><div><dt>Stock pipeline</dt><dd>unit tests ${esc(r.unitTests)} / dashboard ${esc(r.dashboard)}</dd></div><div><dt>Headcount</dt><dd>${esc(verdictWord(r))}</dd></div><div><dt>Boot to verdict</dt><dd class="mono">${esc(formatDuration(r.bootToVerdictMs))}</dd></div><div><dt>Tracers</dt><dd class="mono">${esc(r.tracers ?? '')}</dd></div></dl>`);
  }
  if (id === 'consent-gate-germany') lines.push('<p class="quiet">Passes. Expected: the tests ship to GB only, so the broken path never runs in CI.</p>');
  return { state, html: lines.join('') };
}

// ---- sections ----
const dial = allCases
  .map((c, i) => {
    const ok = recorded(c.id);
    const r = rowOf(c.id);
    const note = ok ? '' : r && r.headcountExit === 2 ? 'run errored, no verdict recorded' : 'not run yet';
    return `<label class="dial-opt${ok ? '' : ' off'}"><input type="radio" name="case" value="${esc(c.id)}"${c.id === defaultCase ? ' checked' : ''}${ok ? '' : ' disabled'}><span class="dial-n mono">${String(i).padStart(2, '0')}</span><span class="dial-t">${esc(c.title)}${note ? `<span class="dial-note">${note}</span>` : ''}</span></label>`;
  })
  .join('');

const firstData = defaultCase ? cases[defaultCase] : coldData;
const cap0 = defaultCase ? captionFor(defaultCase) : { html: `<p class="quiet">No run recorded yet. Run <code class="chip">node faults/bench.mjs</code> in the sample app, then <code class="chip">node site/data.mjs</code> here.</p>` };
const captions = Object.fromEntries(allCases.map((c) => [c.id, captionFor(c.id).html]));

const steps = [
  ['Boot', `Pinned open-source Flagsmith${flagsmithTag ? ` ${esc(flagsmithTag)}` : ''} from one compose file.`, 'docker compose'],
  ['Recreate', 'Your committed export, rebuilt through the Admin API and started.', 'POST …/experiments/ · …/start/'],
  ['Drive tracers', `Your own tests, as <span class="mono">hc-‹run›-‹n›</span> identities${minPerArm ? `, ${esc(minPerArm)} per arm by default` : ''}.`, 'POST /api/v1/identities/ · /api/v1/events'],
  ['Refresh', 'Exposures refresh and results refresh, once.', '…/exposures/refresh/ · …/results/refresh/'],
  ['Judge', 'Four checks, each a number Flagsmith returned against a number Headcount sent.', 'GET …/exposures/ · …/results/'],
];

const proofRows = allCases
  .map((c) => {
    const r = rowOf(c.id);
    const d = cases[c.id];
    const dialSvg = d ? svgMicroDial(d) : svgMicroDial(coldData);
    const cells = [
      ['Planted pull request', `<span class="pf-title">${esc(c.title)}</span>`],
      ['Cause it plants', esc(c.doc ?? (c.id.startsWith('unchanged') ? 'none' : ''))],
      ['Path', r?.path ? esc(r.path) : '<span class="quiet">n/a</span>'],
      ['Stock pipeline', r ? `unit tests ${esc(r.unitTests)} / dashboard ${esc(r.dashboard)}` : '<span class="quiet">not run yet</span>'],
      ['Lint (static)', r?.lint ? esc(r.lint) : '<span class="quiet">not run</span>'],
      ['Headcount', r ? `<span class="word word-${r.headcountExit === 1 ? 'fail' : r.headcountExit === 0 ? 'pass' : 'skip'}">${esc(verdictWord(r).toUpperCase())}</span>` : '<span class="quiet">not run yet</span>'],
      ['Cause named', r?.firstCause ? esc(r.firstCause.title) : r ? '—' : '<span class="quiet">not run yet</span>'],
      ['Boot to verdict', r?.bootToVerdictMs != null ? `<span class="mono">${esc(formatDuration(r.bootToVerdictMs))}</span>` : '<span class="quiet">n/a</span>'],
    ];
    return { c, dialSvg, cells };
  });

const proofTable = `<div class="tbl-wrap"><table class="results proof">
<thead><tr><th scope="col" class="l"><span class="sr">Wheel</span></th>${proofRows[0].cells.map(([h]) => `<th scope="col" class="l">${h}</th>`).join('')}</tr></thead>
<tbody>${proofRows.map(({ c, dialSvg, cells }) => `<tr data-case="${esc(c.id)}"><td class="micro">${dialSvg}</td>${cells.map(([, v]) => `<td class="l">${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
<div class="results-dl">${proofRows.map(({ c, dialSvg, cells }) => `<dl class="rdl"><div class="rdl-h pf-h">${dialSvg}<span>${esc(c.title)}</span></div>${cells.slice(1).map(([h, v]) => `<div class="rd-row"><dt>${h}</dt><dd>${v}</dd></div>`).join('')}</dl>`).join('')}</div>`;

const allFaultsRecorded = faultsRecorded === faultsTotal;
const summaryHtml = allFaultsRecorded && bench.summary.length
  ? bench.summary.map((s) => `<p class="sum">${esc(s)}</p>`).join('')
  : `<p class="sum">Benchmark incomplete: ${faultsRecorded} of ${faultsTotal} planted faults recorded.</p>`;

const inputsTable = `<div class="tbl-wrap"><table class="results inputs"><thead><tr><th class="l" scope="col">Input</th><th class="l" scope="col">Default</th><th class="l" scope="col">What it does</th></tr></thead><tbody>${inputs
  .map((i) => `<tr><td class="l"><code class="chip">${esc(i.name)}</code></td><td class="l mono">${i.default ? esc(i.default) : '<span class="quiet">none</span>'}</td><td class="l wrap">${esc(i.description).replace(/`([^`]+)`/g, '<code>$1</code>')}</td></tr>`)
  .join('')}</tbody></table></div>`;

const legendItems = [
  ['Incised ticks', 'One per tracer Headcount sent into that arm. Cut into the clay: Headcount\'s own record.'],
  ['Glaze', 'One stroke per ring, as long as the count Flagsmith returned for that arm. Flagsmith reports counts per arm, not per tracer.'],
  ['Brass pin', 'Where the glaze should stop: what was sent. A green cap means that check passed.'],
  ['Red hatch and flag', 'Sent, but not counted. The check failed for that arm.'],
  ['Grey hatch', 'Unfinished journeys, accepted either way, or a value Flagsmith did not return: no reading, never a zero.'],
  ['Tray', 'Chips for tracers Flagsmith quarantined because they saw more than one arm.'],
];

const yaml = `- uses: ayushagarwalhere/headcount/action@v1
  with:
    experiment: .headcount/experiment.json
    test-command: npx playwright test`;

const body = `<div class="page landing">
<header class="lnav">
  <a class="brand" href="#top"><span class="caps">Headcount</span></a>
  <nav aria-label="Sections"><a href="#install">Install</a><a href="#how">How it works</a><a href="#proof">Proof</a><a href="#limits">Limits</a><a href="https://github.com/ayushagarwalhere/headcount">Source</a></nav>
</header>
<main id="top">
<section class="hero">
  <div class="hero-copy">
    <h1>Will this pull request break your experiment?</h1>
    <p class="lede">Headcount boots open-source Flagsmith inside CI, sends tracer identities through every arm of your experiment, and fails the pull request when Flagsmith stops counting one.</p>
    <p class="second">Flagsmith's own troubleshooting list says SDKs skip a mistyped event silently. The experiment keeps saying Running. Headcount asks Flagsmith to count before you merge.</p>
    <div class="yaml" id="install"><pre><code>${esc(yaml)}</code></pre><button type="button" class="btn btn-quiet" data-copy="${esc(yaml)}">Copy</button></div>
    <p class="more"><a href="#proof">See the planted-fault benchmark</a></p>
  </div>
  <div class="hero-inst">
    <figure class="wheel" id="hc-wheel">
      <div class="wheel-stage" role="group" tabindex="0" aria-roledescription="instrument" aria-label="Banding wheel: ${firstData.arms.length} arms. Incised scale is tracers sent by Headcount; glaze is what Flagsmith counted." aria-describedby="hc-keys">
        <div class="wheel-svg">${svgWheel(firstData, { id: 'hc-svg' })}</div>
        <div class="wheel-labels" aria-hidden="true"></div>
        <div class="wheel-tip" role="presentation" hidden></div>
      </div>
      <figcaption class="sr" id="hc-keys">Up and Down move between stripes, Left and Right move one tick, Home and End jump to the first tick and the pin, P toggles plan and elevation, R replays.</figcaption>
    </figure>
    <div class="dial-cap" id="dial-cap" aria-live="polite">${cap0.html}</div>
    <div class="cap-row"><p class="lab">Lab run of the Kiln &amp; Co. sample against Flagsmith${flagsmithTag ? ` ${esc(flagsmithTag)}` : ''} with synthetic tracer identities, recorded by <code class="chip">node faults/bench.mjs</code>.</p><button type="button" class="btn" id="hc-replay" data-js-only>Replay</button></div>
    <fieldset class="dial" id="dial">
      <legend class="caps">Fault dial · planted pull requests</legend>
      <div class="dial-opts">${dial}</div>
    </fieldset>
    <p class="dial-err" id="dial-err" role="status" hidden>That case's data could not be read. The table below still has its row.</p>
  </div>
</section>

<section class="sect" id="how" aria-labelledby="h-how">
  <h2 id="h-how" class="caps-h">How it works</h2>
  <ol class="steps">${steps.map(([t, d, api], i) => `<li><span class="step-n mono">${i + 1}</span><h3>${t}</h3><p>${d}</p><p class="api mono">${esc(api)}</p></li>`).join('')}</ol>
</section>

<section class="sect" id="proof" aria-labelledby="h-proof">
  <h2 id="h-proof" class="caps-h">Proof · planted-fault benchmark</h2>
  <p class="quiet intro">Each row is one small pull request against the Kiln &amp; Co. sample, run through the stock pipeline and through Headcount. Rows come from <code class="chip">node faults/bench.mjs</code>; synthetic tracer identities against a throwaway Flagsmith.</p>
  ${proofTable}
  <div class="sums">${summaryHtml}</div>
</section>

<section class="sect two" aria-labelledby="h-read">
  <h2 id="h-read" class="caps-h">Reading the wheel</h2>
  <dl class="legend-dl">${legendItems.map(([t, d]) => `<div><dt>${t}</dt><dd>${d}</dd></div>`).join('')}</dl>
</section>

<section class="sect two" id="limits" aria-labelledby="h-limits">
  <h2 id="h-limits" class="caps-h">Limits</h2>
  <ul class="plain">
    <li><strong>Sample ratio is reported, never asserted.</strong> Flagsmith leaves <code>srm_p_value</code> empty for experiments with a rollout (upstream <a href="https://github.com/Flagsmith/flagsmith/issues/8798">Flagsmith/flagsmith#8798</a>), so the row is informational.</li>
    <li><strong>Only what your tests reach.</strong> A fault on a path the tests never take cannot fail the check. The consent-gate case shows it: the tests ship to GB only, so Germany's broken path never runs in CI, and Headcount passes it.</li>
    <li><strong>Causes that only show in production</strong>, such as an ad blocker or a real traffic mix, are outside a CI check.</li>
  </ul>
</section>

<section class="sect two" aria-labelledby="h-setup">
  <h2 id="h-setup" class="caps-h">Set it up</h2>
  <div>
    <p>Export the experiment once with <code class="chip">headcount export</code>; the admin credential stays on your machine. <code class="chip">headcount export --check</code> exits 1 when the live experiment has drifted from the committed file. Locally, the same check runs with <code class="chip">node bin/headcount.mjs run --test-command "npx playwright test"</code>. GitLab: include <code class="chip">gitlab/headcount.gitlab-ci.yml</code>.</p>
    <p><code class="chip">headcount lint</code> is a static pre-flight that reads the source and the experiment file, with no Docker and no Flagsmith, and annotates the pull request before the full check has booted. It is a first opinion; the full run is the verdict.${lintBench?.summary?.length ? ` Measured by <code class="chip">node faults/lint-bench.mjs</code>: ${lintBench.summary.slice(1, 3).map(esc).join(' ')}` : ''}</p>
    ${inputsTable}
  </div>
</section>

<section class="sect two" aria-labelledby="h-diff">
  <h2 id="h-diff" class="caps-h">How this differs from Flagsmith's sdk-spec</h2>
  <p>Flagsmith's sdk-spec also boots Flagsmith in CI and seeds it through the Admin API, to test that the SDKs behave. Headcount tests that your app, after this pull request, still produces events the engine counts for your experiment, and it reads the exposures and results endpoints to say so.</p>
</section>
</main>
<footer class="foot"><p>MIT licence · <a href="https://github.com/ayushagarwalhere/headcount">github.com/ayushagarwalhere/headcount</a> · Every figure on this page comes from a recorded benchmark run on synthetic tracer identities.</p></footer>
<p class="sr" aria-live="polite" id="hc-live"></p>
</div>`;

const siteCss = read('site.css');
const script = `
(function(){
  var cases = JSON.parse(document.getElementById('hc-cases').textContent);
  var caps = JSON.parse(document.getElementById('hc-caps').textContent);
  var first = ${JSON.stringify(defaultCase)};
  var fig = document.getElementById('hc-wheel');
  var ctl = HeadcountWheel.mount(fig, first ? cases[first] : ${'JSON.parse(document.getElementById("hc-cold").textContent)'});
  var cap = document.getElementById('dial-cap');
  var err = document.getElementById('dial-err');
  function show(id){
    var d = cases[id];
    if (!d) { err.hidden = false; return; }
    err.hidden = true;
    cap.innerHTML = caps[id] || '';
    ctl.setData(d);
    try { var u = new URL(location.href); u.searchParams.set('case', id); history.replaceState(null, '', u); } catch (e) {}
  }
  document.querySelectorAll('input[name=case]').forEach(function(r){ r.addEventListener('change', function(){ if (r.checked) show(r.value); }); });
  var q = new URLSearchParams(location.search).get('case');
  if (q && cases[q] && q !== first) { var el = document.querySelector('input[name=case][value="'+q+'"]'); if (el) { el.checked = true; setTimeout(function(){ show(q); }, 0); } }
  var rp = document.getElementById('hc-replay'); if (rp) rp.addEventListener('click', function(){ ctl.replay(); });
  document.querySelectorAll('[data-copy]').forEach(function(b){ b.addEventListener('click', function(){ var t=b.dataset.copy; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).catch(function(){ var a=document.createElement('textarea'); a.value=t; document.body.appendChild(a); a.select(); try{document.execCommand('copy');}catch(e){} a.remove(); }).then(function(){ var w=b.textContent; b.textContent='Copied'; setTimeout(function(){ b.textContent=w; },1600); }); }); });
  window.__hcLanding = ctl;
})();`;

let html = pageShell({ title: 'Headcount: will this pull request break your experiment?', body, data: null, extraCss: siteCss });
const dataScripts = `${jsonScript('hc-cases', cases)}${jsonScript('hc-caps', captions)}${jsonScript('hc-cold', coldData)}`;
const bundle = readFileSync(join(here, '..', 'action', 'report', 'assets', 'wheel.iife.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
html = html.replace('</body>', () => `${dataScripts}<script>${bundle}</script><script>${script}</script>\n</body>`);
if (/\d{4}-\d{2}-\d{2}/.test(html.replace(/base64,[A-Za-z0-9+/=]+/g, ''))) throw new Error('a calendar date found its way into the landing page');
writeFileSync(outFile, html);
console.log(`site/index.html ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB, ${Object.keys(cases).length} recorded cases`);
