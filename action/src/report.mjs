// Output: the terminal report (local mode), the GitHub job summary (Markdown), inline
// annotations (workflow commands), and a JSON result for other tools.

import { c, table, mark, formatDuration } from './ui.mjs';
import { armHeadline, failingArms, metricVariants, CONTROL, SRM_UPSTREAM_NOTE } from './verdict.mjs';
import { primaryCause } from './causes.mjs';
import { dashboardSummaryLine, RESULTS_FILE } from './dashboard-shot.mjs';
import { badgeState, BADGE_FILE, DOCS_URL as BADGE_DOCS } from './badge.mjs';

const pct = (x) => (x == null ? '' : `${(x * 100).toFixed(1)}%`);
const signedPct = (x) => (x == null ? '' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);
const num = (x) => (x == null ? '' : Number.isInteger(x) ? String(x) : x.toFixed(2));

/** Flagsmith's results table: one row per arm per metric, exactly the numbers it returned. */
export function resultsRows(result) {
  const { verdict, metrics, results } = result;
  const payload = results?.payload ?? null;
  const rows = [];
  for (const arm of verdict.arms) {
    const a = verdict.perArm[arm.label];
    for (const m of metrics) {
      const stats = metricVariants(payload, m.id)?.[arm.key] ?? null;
      const inf = (payload?.metrics ?? []).find((x) => x.metric_id === m.id)?.inference?.[arm.key] ?? null;
      rows.push({
        arm: arm.label,
        metric: m.name,
        sent: a.sent.tracers,
        exposures: a.exposures,
        identities: stats?.n ?? 0,
        value: stats ? stats.sum : 0,
        rate: stats && stats.n && m.aggregation === 'occurrence' ? stats.sum / stats.n : null,
        mean: stats && stats.n && m.aggregation !== 'occurrence' ? stats.sum / stats.n : null,
        lift: arm.key === CONTROL ? null : inf?.lift ?? null,
        chance: arm.key === CONTROL ? null : inf?.chance_to_win ?? null,
        expected: a.metrics[m.name]?.expected ?? null,
      });
    }
  }
  return rows;
}

function causeFor(result, armLabel) {
  // A cause found for one arm only ("... in variation show-paypal") goes on that arm's line;
  // otherwise every failing arm shows the primary cause. The full list is printed once below.
  const tag = armLabel === CONTROL ? ' in control.' : ` in variation ${armLabel}.`;
  const own = result.causes.filter((c0) => c0.because.endsWith(tag));
  if (own.length) return primaryCause(own);
  const general = result.causes.filter((c0) => !/ in (control|variation \S+)\.$/.test(c0.because));
  return primaryCause(general);
}

function timingLine(t) {
  const parts = [
    ['boot', t.boot],
    ['seed', t.seed],
    ['tracers', t.drive],
    ['settle', t.settle],
    ['refresh', t.refresh],
  ]
    .filter(([, v]) => v != null)
    .map(([k, v]) => `${k} ${formatDuration(v)}`);
  return `${formatDuration(t.total)} boot to verdict (${parts.join(', ')})`;
}

// ---- terminal ----------------------------------------------------------------

export function terminalReport(result) {
  const { verdict, spec, causes, timing } = result;
  const out = [];
  const status = verdict.passed ? c.green(c.bold(' PASS ')) : c.red(c.bold(' FAIL '));
  out.push('');
  out.push(`${c.bold('Headcount')}  ${spec.experiment.name}  ${c.grey(`(${spec.feature.name})`)}   ${status}`);
  out.push(c.grey(`  Flagsmith ${result.flagsmithVersion} booted for this run · run ${result.run} · ${verdict.rows.find((r) => r.id === 'exposures') ? result.tracersSent : 0} tracers`));
  if (result.flagsmith?.sentence) out.push(`  ${c.bold('Flagsmith says:')}${result.flagsmith.sentence.slice('Flagsmith says:'.length)}`);
  out.push('');

  out.push(c.bold("  Flagsmith's results"));
  const rr = resultsRows(result);
  out.push(
    table(
      [
        { key: 'arm', label: 'Arm' },
        { key: 'sent', label: 'Tracers sent', align: 'right' },
        { key: 'exposures', label: 'Exposures', align: 'right' },
        { key: 'metric', label: 'Metric' },
        { key: 'identities', label: 'Identities', align: 'right' },
        { key: 'value', label: 'Value', align: 'right' },
        { key: 'expected', label: 'Tests fired', align: 'right' },
        { key: 'rate', label: 'Rate', align: 'right' },
        { key: 'lift', label: 'Lift', align: 'right' },
      ],
      rr.map((r) => ({
        ...r,
        exposures: r.exposures === r.sent ? String(r.exposures) : c.red(String(r.exposures)),
        value: r.expected != null && r.value !== r.expected ? c.red(num(r.value)) : num(r.value),
        expected: num(r.expected),
        rate: pct(r.rate ?? null),
        lift: signedPct(r.lift),
      })),
      { indent: 4 },
    ),
  );
  out.push('');

  out.push(c.bold('  Checks'));
  out.push(
    table(
      [
        { key: 'mark', label: '' },
        { key: 'id', label: 'Check' },
        { key: 'arm', label: 'Arm' },
        { key: 'text', label: 'Flagsmith says' },
      ],
      verdict.rows.map((r) => ({
        mark: mark[r.status](),
        id: r.id + (r.metric ? ` (${r.metric})` : ''),
        arm: r.arm,
        text: r.id === 'sample-ratio' && r.counted == null && r.text.includes(SRM_UPSTREAM_NOTE) ? 'srm_p_value is null (informational, upstream #8798)' : r.text,
      })),
      { indent: 4 },
    ),
  );
  out.push('');

  if (!verdict.passed) {
    out.push(c.bold('  Why'));
    for (const arm of failingArms(verdict)) {
      const cause = causeFor(result, arm);
      out.push(`    ${c.red('✗')} ${armHeadline(verdict, arm)}${cause ? ` ${cause.because}` : ''}`);
    }
    for (const r of verdict.rows.filter((x) => x.status === 'fail' && x.arm === 'all')) out.push(`    ${c.red('✗')} ${r.id}: ${r.text}`);
    if (result.impact?.lines?.length) {
      out.push('', `  ${c.bold('Impact in users')}`);
      for (const l of result.impact.lines) out.push(`    ${l.line}`);
      out.push(`    ${c.grey(result.impact.footnote)}`);
    }
    if (causes.length) {
      out.push('');
      for (const cause of causes) {
        out.push(`    ${c.yellow('Cause')}  ${cause.title}.`);
        out.push(`           ${cause.because}`);
        if (cause.location) {
          out.push(`           ${c.cyan(`${cause.location.file}:${cause.location.line}`)}  ${c.grey(cause.location.text.slice(0, 100))}`);
        }
      }
    } else {
      out.push(`    ${c.grey('No cause from Flagsmith’s troubleshooting list matched the evidence. Read the proxy record in')} ${result.paths?.records ?? ''}`);
    }
    out.push('');
  }

  if (result.dashboard?.status === 'captured' && result.paths?.summary) out.push(`  ${c.bold("Flagsmith's own results page")}  ${result.paths.summary.replace(/summary\.md$/, RESULTS_FILE)}`);
  out.push(`  ${c.bold('Run time')}  ${timingLine(timing)}`);
  if (result.notes?.length) for (const n of result.notes) out.push(`  ${c.grey(n)}`);
  out.push('');
  return out.join('\n');
}

// ---- GitHub job summary ---------------------------------------------------

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');

export function markdownSummary(result) {
  const { verdict, spec, causes, timing } = result;
  const md = [];
  const icon = verdict.passed ? '✅' : '❌';
  md.push(`## ${icon} Headcount: ${verdict.passed ? 'every arm is still counted' : 'this pull request breaks the experiment'}`);
  md.push('');
  if (result.flagsmith?.sentence) md.push(`**Flagsmith says:**${esc(result.flagsmith.sentence.slice('Flagsmith says:'.length))}`, '');
  md.push(
    `**${esc(spec.experiment.name)}** on flag \`${spec.feature.name}\`, checked against open-source Flagsmith ${result.flagsmithVersion} booted for this run, with ${result.tracersSent} tracer identities driven through the app's own tests.`,
  );
  md.push('');

  if (!verdict.passed) {
    for (const arm of failingArms(verdict)) {
      const cause = causeFor(result, arm);
      md.push(`- **${esc(armHeadline(verdict, arm))}**${cause ? ` ${esc(cause.because)}` : ''}`);
    }
    for (const r of verdict.rows.filter((x) => x.status === 'fail' && x.arm === 'all')) md.push(`- **${esc(r.id)}: ${esc(r.text)}**`);
    md.push('');
    if (result.impact?.lines?.length) {
      md.push('**Impact in users**', '');
      for (const l of result.impact.lines) md.push(`- ${esc(l.line)}`);
      md.push('', `<sub>${esc(result.impact.footnote)}</sub>`, '');
    }
  }

  md.push("### Flagsmith's results");
  md.push('');
  md.push('| Arm | Tracers sent | Exposures counted | Metric | Identities in results | Metric value | Tests fired | Rate | Lift | Chance to win |');
  md.push('|---|--:|--:|---|--:|--:|--:|--:|--:|--:|');
  for (const r of resultsRows(result)) {
    const bad = (cond, v) => (cond ? `**${v}** ⚠️` : v);
    md.push(
      `| \`${esc(r.arm)}\` | ${r.sent} | ${bad(r.exposures !== r.sent, r.exposures)} | ${esc(r.metric)} | ${r.identities} | ${bad(r.expected != null && r.value !== r.expected, num(r.value))} | ${num(r.expected)} | ${pct(r.rate)} | ${signedPct(r.lift)} | ${pct(r.chance)} |`,
    );
  }
  md.push('');
  md.push('### Checks');
  md.push('');
  md.push('| | Check | Arm | Flagsmith says |');
  md.push('|---|---|---|---|');
  const icons = { pass: '✅', fail: '❌', info: 'ℹ️' };
  for (const r of verdict.rows) {
    const text = r.id === 'sample-ratio' && r.counted == null && r.text.includes(SRM_UPSTREAM_NOTE) ? `srm_p_value is null. ${SRM_UPSTREAM_NOTE}` : r.text;
    md.push(`| ${icons[r.status]} | ${r.id}${r.metric ? ` (${esc(r.metric)})` : ''} | \`${esc(r.arm)}\` | ${esc(text)} |`);
  }
  md.push('');

  if (causes.length) {
    md.push("### Cause (from Flagsmith's troubleshooting list)");
    md.push('');
    for (const cause of causes) {
      const loc = cause.location ? ` \`${cause.location.file}:${cause.location.line}\`` : '';
      md.push(`- **${esc(cause.title)}.** ${esc(cause.because)}${loc}`);
      if (cause.location) md.push(`  \`\`\`\n  ${cause.location.text.slice(0, 160)}\n  \`\`\``);
    }
    md.push('');
  }

  const shotLine = dashboardSummaryLine(result.dashboard, { artifact: result.dashboard?.artifact });
  if (shotLine) md.push(shotLine, '');
  md.push(`**Run time:** ${timingLine(timing)}.`);
  md.push('', `**Badge:** \`${BADGE_FILE}\` beside report.html reads "${badgeState(verdict).message}". To show it in a README, [publish it from main](${BADGE_DOCS}).`);
  if (result.notes?.length) {
    md.push('');
    for (const n of result.notes) md.push(`> ${esc(n)}`);
  }
  md.push('');
  return md.join('\n');
}

// ---- annotations ----------------------------------------------------------

const prop = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C');
const data = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** GitHub workflow commands: one error annotation per cause with a location, else one at the experiment file. */
export function annotations(result, { experimentFile }) {
  const lines = [];
  if (result.verdict.passed) return lines;
  const located = result.causes.filter((c0) => c0.location);
  for (const cause of located) {
    lines.push(
      `::error file=${prop(cause.location.file)},line=${cause.location.line},title=${prop(`Headcount: ${cause.title}`)}::${data(cause.because)}`,
    );
  }
  if (!located.length) {
    const first = failingArms(result.verdict)[0];
    // When only an all-arms row fails (quarantine, coverage), its own text is the message.
    const message = first ? armHeadline(result.verdict, first) : result.verdict.rows.find((r) => r.status === 'fail')?.text ?? 'a check failed';
    lines.push(`::error file=${prop(experimentFile)},title=${prop('Headcount: an arm is not counted')}::${data(message)}`);
  }
  return lines;
}
