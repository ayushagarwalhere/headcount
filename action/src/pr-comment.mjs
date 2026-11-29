// Sticky pull request comment.
//
// The job summary is where the full report lives, but reviewers rarely open it and GitHub hides
// it from visitors who are not signed in. So on pull_request events Headcount also keeps one
// short comment in the pull request conversation with the verdict: the headline, the impact
// line, the one-click fix (when one was posted), the per-variant counts and a link to the run.
//
// One comment per job leg. Each leg finds its own comment by a hidden marker
// (<!-- headcount-comment:<leg> -->) and edits it in place on every rerun, so a red comment turns
// green when the fix lands. Legs do not share a comment: two legs finishing together would each
// read the old body and the second write would drop the first one's section.
//
// Never throws and never fails the job: a 403, 404 or 422 (fork pull requests, read-only tokens)
// or a network error becomes a note.

import { appendFileSync } from 'node:fs';
import { primaryCause } from './causes.mjs';
import { repoPath } from './suggest.mjs';

const MARKER = 'headcount-comment';
export const markerFor = (leg) => `<!-- ${MARKER}:${String(leg || 'default').replace(/-->/g, '')} -->`;

const CONTROL = 'control';
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');
const fmt = (n) => (n == null ? '-' : Number.isInteger(n) ? String(n) : Number(n).toFixed(2));
const armName = (arm) => (arm === CONTROL ? 'control' : `variation ${arm}`);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** A readable leg title from the artifact name: `headcount-browser` reads as `browser`. */
export function legTitle(leg) {
  const s = String(leg ?? '').replace(/^headcount-(report-)?/, '').trim();
  return s && s !== 'default' ? s : null;
}

/** Per-arm counts from the verdict rows (works on a live result and on a recorded result.json). */
export function armTable(rows) {
  const arms = [];
  const metrics = [];
  for (const r of rows ?? []) {
    if (r.arm === 'all') continue;
    if (!arms.includes(r.arm)) arms.push(r.arm);
    if (r.id === 'conversions' && r.metric && !metrics.includes(r.metric)) metrics.push(r.metric);
  }
  return {
    metrics,
    arms: arms.map((arm) => {
      const own = rows.filter((r) => r.arm === arm);
      const exp = own.find((r) => r.id === 'exposures');
      return {
        arm,
        sent: exp?.expected ?? null,
        exposures: exp?.counted ?? null,
        exposuresFail: exp?.status === 'fail',
        missing: own.some((r) => r.id === 'results' && r.status === 'fail'),
        metrics: Object.fromEntries(
          metrics.map((m) => {
            const row = own.find((r) => r.id === 'conversions' && r.metric === m);
            return [m, { fired: row?.expected ?? null, counted: row?.counted ?? null, fail: row?.status === 'fail' }];
          }),
        ),
        failed: own.some((r) => r.status === 'fail'),
      };
    }),
  };
}

/** What a failing arm lost, in one phrase: exposures first, then results, then the worst metric. */
function lossPhrase(a) {
  if (a.exposuresFail) return `${fmt(a.exposures)} of ${fmt(a.sent)} test users counted`;
  if (a.missing) return "missing from Flagsmith's results";
  const worst = Object.entries(a.metrics)
    .filter(([, m]) => m.fail && m.fired > 0)
    .sort(([, x], [, y]) => (x.counted ?? 0) / x.fired - (y.counted ?? 0) / y.fired)[0];
  if (worst) return `${fmt(worst[1].counted)} of ${fmt(worst[1].fired)} ${worst[0]} conversions counted`;
  return 'not counted as the tests expect';
}

function causeForArm(causes, arm) {
  const tag = arm === CONTROL ? ' in control.' : ` in variation ${arm}.`;
  const own = causes.filter((c) => String(c.because).endsWith(tag));
  return primaryCause(own.length ? own : causes);
}

function fileLink(location, ctx) {
  const path = repoPath(location.file, ctx.workingDirectory ?? '.');
  const label = `${path} line ${location.line}`;
  // A removed line has no line on the head commit; name it without a link.
  if (location.kind !== 'add' || !ctx.repo || !ctx.sha) return `\`${label}\`${location.kind === 'del' ? ' (a removed line)' : ''}`;
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `[${label}](${serverUrl(ctx)}/${ctx.repo}/blob/${ctx.sha}/${encoded}#L${location.line})`;
}

const serverUrl = (ctx) => String(ctx.serverUrl || 'https://github.com').replace(/\/+$/, '');

export function runUrl(ctx) {
  if (!ctx.runId || !ctx.repo) return null;
  return `${serverUrl(ctx)}/${ctx.repo}/actions/runs/${ctx.runId}`;
}

/** The suggestions on the pull request for this run: posted now, or posted by an earlier run. */
function suggestedLines(outcome) {
  if (!outcome) return [];
  const on = [...(outcome.posted ?? []), ...(outcome.skipped ?? []).filter((x) => x.why === 'already posted').map((x) => x.suggestion)];
  return on.filter(Boolean);
}

/**
 * The comment body.
 *   result: a live run result ({ verdict, causes, impact, notes, spec }) or a recorded
 *           result.json ({ passed, rows, causes, notes }) with `impact` added when wanted
 *   ctx:    { leg, repo, sha, serverUrl, runId, workingDirectory, suggestions (postSuggestions
 *           outcome), notes (extra lines for the details) }
 */
export function prCommentBody(result, ctx = {}) {
  const rows = result?.verdict?.rows ?? result?.rows ?? [];
  const passed = result?.verdict?.passed ?? result?.passed ?? false;
  const causes = result?.causes ?? [];
  const title = legTitle(ctx.leg);
  const who = title ? `Headcount (${title})` : 'Headcount';
  const { arms, metrics } = armTable(rows);
  const md = [markerFor(ctx.leg)];
  // The experiment's own state as Flagsmith returned it (src/flagsmith-state.mjs).
  const says = result?.flagsmith?.sentence ? `**Flagsmith says:**${result.flagsmith.sentence.replace(/^Flagsmith says:/, '')}` : null;

  if (passed) {
    const counts = arms.map((a) => [a.arm, a.exposures, a.sent]);
    const same = counts.length && counts.every(([, c, s]) => c === counts[0][1] && s === counts[0][2]);
    const tail = same
      ? `${fmt(counts[0][1])} of ${fmt(counts[0][2])} test users in each`
      : counts.map(([arm, c, s], i) => `${fmt(c)} of ${fmt(s)}${i === 0 ? ' test users' : ''} in ${arm}`).join(', ');
    md.push(`### ${who}: pass`, '', `**Every variant still counted: ${tail}.**`);
    if (says) md.push('', says);
  } else {
    const failing = arms.filter((a) => a.failed);
    md.push(`### ${who}: this pull request breaks the experiment`, '');
    if (failing.length === 1) {
      const a = failing[0];
      md.push(`**${armName(a.arm).replace(/^./, (x) => x.toUpperCase())} is not counted: ${lossPhrase(a)}.**`);
    } else if (failing.length > 1) {
      md.push(`**${failing.map((a) => armName(a.arm)).join(' and ').replace(/^./, (x) => x.toUpperCase())} are not counted.**`);
    } else {
      const all = rows.find((r) => r.status === 'fail');
      md.push(`**${all ? `${all.id}: ${all.text}` : 'A check failed'}.**`);
    }
    const cause = failing.length ? causeForArm(causes, failing[0].arm) : primaryCause(causes);
    if (cause) md.push(`${cause.title}. ${cause.because}${cause.location ? ` ${fileLink(cause.location, ctx)}` : ''}`);
    else md.push("No cause from Flagsmith's troubleshooting list matched the evidence; the run record has the details.");
    if (says) md.push('', says);
    const impact = result?.impact?.lines ?? [];
    if (impact.length) md.push('', ...impact.map((l) => l.line));
    const fixes = suggestedLines(ctx.suggestions);
    if (fixes.length) {
      md.push('', fixes.map((s) => `One-click fix suggested on line ${s.line} of \`${s.path}\`.`).join(' '));
    }
  }

  md.push('');
  const metricCols = metrics.flatMap((m) => [`${esc(m)} fired`, `${esc(m)} counted`]);
  md.push(`| Variant | Test users sent | Exposures counted |${metricCols.map((c) => ` ${c} |`).join('')}`);
  md.push(`|---|--:|--:|${metricCols.map(() => '--:|').join('')}`);
  for (const a of arms) {
    const bold = (bad, v) => (bad ? `**${v}**` : v);
    const cells = metrics.flatMap((m) => [fmt(a.metrics[m].fired), bold(a.metrics[m].fail, fmt(a.metrics[m].counted))]);
    md.push(`| \`${esc(a.arm)}\` | ${fmt(a.sent)} | ${bold(a.exposuresFail || a.missing, fmt(a.exposures))} |${cells.map((c) => ` ${c} |`).join('')}`);
  }

  const run = runUrl(ctx);
  md.push('', run ? `Full report: [the Actions run](${run}) (job summary and the report artifact).` : 'Full report: the job summary and the report artifact.');

  // The rest, collapsed.
  const more = [];
  more.push('Checks, from the numbers Flagsmith returned:', '');
  for (const r of rows) more.push(`- ${r.status}: ${r.id}${r.metric ? ` (${r.metric})` : ''}, ${r.arm === 'all' ? 'all variants' : r.arm}: ${r.text}`);
  if (causes.length) {
    more.push('', 'Causes:', '');
    for (const c of causes) more.push(`- ${c.title}. ${c.because}${c.location ? ` ${fileLink(c.location, ctx)}` : ''}`);
  }
  if (result?.impact?.footnote && !passed) more.push('', result.impact.footnote);
  const notes = [...(result?.notes ?? []), ...(ctx.suggestions?.notes ?? []), ...(ctx.notes ?? [])];
  if (notes.length) more.push('', 'Notes:', '', ...notes.map((n) => `- ${n}`));
  md.push('', '<details><summary>All checks, causes and notes</summary>', '', ...more, '', '</details>', '');
  return md.join('\n');
}

/** Comment for a run that could not reach a verdict, so a stale pass or fail does not stay up. */
export function prCommentErrorBody(message, ctx = {}) {
  const title = legTitle(ctx.leg);
  const who = title ? `Headcount (${title})` : 'Headcount';
  const run = runUrl(ctx);
  const firstLine = String(message ?? '').split('\n')[0].slice(0, 300);
  return [
    markerFor(ctx.leg),
    `### ${who}: could not run`,
    '',
    '**No verdict on the experiment: the check stopped before Flagsmith could count anything.**',
    '',
    `> ${firstLine}`,
    '',
    run ? `Details: [the Actions run](${run}).` : 'Details: the job log.',
    '',
  ].join('\n');
}

// ---- posting ----------------------------------------------------------------

const QUIET_STATUSES = new Set([403, 404, 422]);

async function apiError(res) {
  let detail = '';
  try {
    const body = await res.json();
    detail = body?.message ? `: ${body.message}` : '';
  } catch {
    // no JSON body
  }
  return `${res.status}${detail}${QUIET_STATUSES.has(res.status) ? ' (a fork pull request or a token without pull-requests: write)' : ''}`;
}

/**
 * Create or update this leg's comment on the pull request.
 * Returns { action: 'created' | 'updated' | 'unchanged' | null, url, notes }.
 */
export async function upsertPrComment({
  token,
  repo,
  pr,
  body,
  leg,
  fetch = globalThis.fetch,
  apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com',
}) {
  const out = { action: null, url: null, notes: [] };
  if (!token || !repo || !pr) {
    out.notes.push('The pull request comment was not posted: no token, repository or pull request number (it is posted on pull_request events only).');
    return out;
  }
  const marker = markerFor(leg);
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${repo}`;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'headcount',
  };
  try {
    const found = [];
    for (let page = 1; page <= 30; page++) {
      const res = await fetch(`${base}/issues/${pr}/comments?per_page=100&page=${page}`, { headers });
      if (!res.ok) {
        out.notes.push(`The pull request comment was not posted: listing comments answered ${await apiError(res)}.`);
        return out;
      }
      const batch = await res.json();
      for (const c of Array.isArray(batch) ? batch : []) if (String(c?.body ?? '').includes(marker)) found.push(c);
      if (!Array.isArray(batch) || batch.length < 100) break;
    }
    // Prefer the comment a bot wrote (the Action's token), in case someone quoted the marker.
    const existing = found.find((c) => c?.user?.type === 'Bot') ?? found[0];
    if (existing) {
      if (existing.body === body) return { ...out, action: 'unchanged', url: existing.html_url ?? null };
      const res = await fetch(`${base}/issues/comments/${existing.id}`, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      if (!res.ok) {
        out.notes.push(`The pull request comment was not updated: GitHub answered ${await apiError(res)}.`);
        return out;
      }
      const json = await res.json().catch(() => ({}));
      return { ...out, action: 'updated', url: json?.html_url ?? existing.html_url ?? null };
    }
    const res = await fetch(`${base}/issues/${pr}/comments`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) {
      out.notes.push(`The pull request comment was not posted: GitHub answered ${await apiError(res)}.`);
      return out;
    }
    const json = await res.json().catch(() => ({}));
    return { ...out, action: 'created', url: json?.html_url ?? null };
  } catch (err) {
    out.notes.push(`The pull request comment was not posted: ${err?.message ?? err}.`);
    return out;
  }
}

/** Context from the Action's environment. */
export function prCommentContext(opts = {}, env = process.env) {
  return {
    // Not the report artifact's default name: that one carries the run attempt, and a rerun
    // must find the same comment.
    leg: opts.leg || env.HEADCOUNT_COMMENT_LEG || env.GITHUB_JOB || 'default',
    repo: opts.repo ?? env.GITHUB_REPOSITORY,
    pr: opts.pr,
    sha: opts.commitId,
    serverUrl: env.GITHUB_SERVER_URL,
    runId: env.GITHUB_RUN_ID,
    workingDirectory: opts.workingDirectory ?? '.',
    suggestions: opts.suggestions ?? null,
  };
}

function summaryLine(outcome) {
  if (outcome.action === 'created') return `Verdict posted as a comment on the pull request${outcome.url ? `: ${outcome.url}` : ''}.`;
  if (outcome.action === 'updated') return `Verdict updated in the pull request comment${outcome.url ? `: ${outcome.url}` : ''}.`;
  if (outcome.action === 'unchanged') return 'The pull request comment already shows this verdict.';
  return outcome.notes.map((n) => `> ${n}`).join('\n');
}

/**
 * After `headcount run` (or a run that could not reach a verdict, with `error`): build and post
 * the comment, and append one line about it to the summary. Never throws.
 */
export async function prCommentAfterRun(result, opts = {}) {
  try {
    const ctx = prCommentContext(opts);
    const body = opts.error != null ? prCommentErrorBody(opts.error, ctx) : prCommentBody(result, ctx);
    const outcome = await upsertPrComment({ token: opts.token ?? process.env.HEADCOUNT_GITHUB_TOKEN, repo: ctx.repo, pr: ctx.pr, body, leg: ctx.leg, fetch: opts.fetch });
    if (opts.summaryFile) {
      try {
        appendFileSync(opts.summaryFile, `\n${summaryLine(outcome)}\n`);
      } catch {
        // the summary is a convenience
      }
    }
    return { body, outcome };
  } catch (err) {
    return { body: null, outcome: { action: null, url: null, notes: [`The pull request comment was not posted: ${err?.message ?? err}.`] } };
  }
}
