// One-click fix suggestions.
//
// When a cause sits on a line the pull request added, and the fix is an exact, mechanical edit of
// that one line, Headcount builds a GitHub review comment with a ```suggestion block so the fix is
// one click to commit. Supported fixes:
//
//   - event-name      the wrong event literal on the line becomes the metric's exact event name
//   - outside-rollout a renamed trait key becomes the key the audience segment reads, or a trait
//                     literal in the wrong case ('gb') becomes the segment's value ('GB')
//   - timestamp       Math.floor(Date.now() / 1000) (seconds) becomes Date.now() (milliseconds)
//
// Anything else gets no suggestion: a wrong one-click fix is worse than none. Every suggestion is
// also printed in the job summary, so it shows when posting is not allowed (fork pull requests,
// read-only tokens).

import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { loadDiff } from './diff.mjs';
import { segmentTraitKeys } from './causes.mjs';

const MARKER = 'headcount-suggestion';
const markerFor = (hash) => `<!-- ${MARKER}:${hash} -->`;
const MARKER_RE = new RegExp(`<!-- ${MARKER}:([0-9a-f]+) -->`, 'g');

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const IDENT = /^[A-Za-z_$][\w$]*$/;

// Test files assert on whatever the code does; a "fix" there would only make a test lie.
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/** Repo-relative path: diffs from git are already repo-relative, patch files are app-relative. */
export function repoPath(file, workingDirectory = '.') {
  const clean = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  const wd = String(workingDirectory ?? '.').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!wd || wd === '.') return clean;
  return clean === wd || clean.startsWith(`${wd}/`) ? clean : `${wd}/${clean}`;
}

/** Every match of `re` (global) in `text`, as [{ index, match }]. */
function allMatches(text, re) {
  return [...text.matchAll(re)].map((m) => ({ index: m.index, match: m }));
}

/** Replace the single quoted literal `from` with `to` on the line, keeping the quote style. */
function replaceQuoted(text, from, to) {
  const hits = allMatches(text, new RegExp(`(['"\`])${escRe(from)}\\1`, 'g'));
  if (hits.length !== 1) return null;
  const { index, match } = hits[0];
  const q = match[1];
  if (to.includes(q) || to.includes('\\')) return null;
  return text.slice(0, index) + q + to + q + text.slice(index + match[0].length);
}

// ---- reading a cause --------------------------------------------------------

function eventNameFix(cause) {
  if (cause.expected && cause.sent) return { expected: cause.expected, sent: cause.sent };
  const m = /^Metric expects (\S+), app sends (\S+?)(?: in (?:control|variation \S+))?\.$/.exec(cause.because ?? '');
  return m ? { expected: m[1], sent: m[2] } : null;
}

function traitRename(cause) {
  const m = /reads trait ([\w$.-]+); the app sent ([\w$.-]+)\.$/.exec(cause.because ?? '');
  return m ? { expected: m[1], sent: m[2] } : null;
}

/** Literal values a segment accepts for `key` (EQUAL and IN conditions only). */
function segmentValues(spec, key) {
  const out = [];
  const audience = new Set(spec?.experiment?.rollout?.audience?.segments ?? []);
  const walk = (rules) => {
    for (const r of rules ?? []) {
      for (const c of r.conditions ?? []) {
        if (c.property !== key) continue;
        if (c.operator === 'EQUAL') out.push(String(c.value));
        else if (c.operator === 'IN') out.push(...String(c.value).split(',').map((v) => v.trim()).filter(Boolean));
      }
      walk(r.rules);
    }
  };
  for (const s of spec?.segments ?? []) if (!audience.size || audience.has(s.name)) walk(s.rules);
  return [...new Set(out)];
}

/** The fixed line and a one-sentence reason, or null when the fix is not exact. */
function fixLine(cause, text, { spec }) {
  if (cause.id === 'event-name') {
    const names = eventNameFix(cause);
    if (!names || names.expected === names.sent) return null;
    const fixed = replaceQuoted(text, names.sent, names.expected);
    if (!fixed) return null;
    return { fixed, reason: `The metric counts \`${names.expected}\`, but this line sends \`${names.sent}\`, so Flagsmith never counts these conversions.` };
  }

  if (cause.id === 'outside-rollout') {
    const rename = traitRename(cause);
    if (rename) {
      const known = spec ? (spec.segments ?? []).flatMap(segmentTraitKeys) : [rename.expected];
      if (!known.includes(rename.expected)) return null;
      // The sent key as an object key: bare, or quoted. Exactly one on the line.
      const re = new RegExp(`(?<![\\w$.])(['"]?)${escRe(rename.sent)}\\1(?=\\s*:)`, 'g');
      const hits = allMatches(text, re);
      if (hits.length !== 1) return null;
      const { index, match } = hits[0];
      const q = match[1];
      if (!q && !IDENT.test(rename.expected)) return null;
      const fixed = text.slice(0, index) + q + rename.expected + q + text.slice(index + match[0].length);
      return { fixed, reason: `The audience segment reads the trait \`${rename.expected}\`, but this line sets \`${rename.sent}\`, so no shopper matches the audience.` };
    }
    // Trait value in the wrong case, when the segment value is a literal and the line sets a literal.
    if (!spec) return null;
    for (const key of [...new Set((spec.segments ?? []).flatMap(segmentTraitKeys))]) {
      const values = segmentValues(spec, key);
      if (!values.length) continue;
      const re = new RegExp(`(?<![\\w$.])(['"]?)${escRe(key)}\\1\\s*:\\s*(['"])([^'"\\\\]*)\\2`, 'g');
      const hits = allMatches(text, re);
      if (hits.length !== 1) continue;
      const { index, match } = hits[0];
      const value = match[3];
      if (values.includes(value)) continue;
      const same = values.filter((v) => v.toLowerCase() === value.toLowerCase());
      if (same.length !== 1) continue;
      const start = index + match[0].length - value.length - 1;
      const fixed = text.slice(0, start) + same[0] + text.slice(start + value.length);
      return { fixed, reason: `The audience segment matches \`${key}\` = \`${same[0]}\` exactly, but this line sends \`${value}\`, so no shopper matches the audience.` };
    }
    return null;
  }

  if (cause.id === 'timestamp') {
    if (!/timestamp/i.test(text)) return null;
    if (!/\b(seconds|10 digits)\b/.test(cause.because ?? '')) return null;
    const patterns = [
      /Math\.(?:floor|round|trunc)\(\s*Date\.now\(\)\s*\/\s*1000\s*\)/g,
      /Math\.(?:floor|round|trunc)\(\s*new Date\(\)\.getTime\(\)\s*\/\s*1000\s*\)/g,
    ];
    const hits = patterns.flatMap((re) => allMatches(text, re));
    if (hits.length !== 1) return null;
    const { index, match } = hits[0];
    const fixed = text.slice(0, index) + 'Date.now()' + text.slice(index + match[0].length);
    return { fixed, reason: 'Flagsmith expects event timestamps in milliseconds, but this line sends seconds, so every event is rejected.' };
  }

  return null;
}

// ---- building ---------------------------------------------------------------

export function suggestionHash(path, old, fixed) {
  return createHash('sha256').update(`${path}\n${old}\n${fixed}`).digest('hex').slice(0, 16);
}

/**
 * Suggestions for the causes in `result` that sit on an added line of the diff.
 *   result: a run result (or a recorded result.json) with `causes`, and `spec` when known
 *   diff:   parsed diff lines (parseUnifiedDiff)
 *   opts:   { workingDirectory, spec }
 * Returns [{ path, line, body, fix: { id, old, new, reason, hash } }].
 */
export function buildSuggestions(result, diff, { workingDirectory = '.', spec = result?.spec } = {}) {
  const out = [];
  const seen = new Set();
  for (const cause of result?.causes ?? []) {
    const loc = cause.location;
    if (!loc || loc.kind !== 'add' || !loc.file || !(loc.line > 0)) continue;
    if (TEST_PATH.test(loc.file.replace(/\\/g, '/'))) continue;
    // The full line from the diff (the cause keeps a trimmed copy): it must be an added line.
    const row = (diff ?? []).find((l) => l.kind === 'add' && l.file === loc.file && l.line === loc.line);
    if (!row || (loc.text && row.text.trim() !== loc.text.trim())) continue;
    const old = row.text.replace(/\r$/, '');
    const fix = fixLine(cause, old, { spec });
    if (!fix || fix.fixed === old) continue;
    const path = repoPath(loc.file, workingDirectory);
    const hash = suggestionHash(path, old, fix.fixed);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const body = [`Headcount: ${fix.reason}`, '', '```suggestion', fix.fixed, '```', '', markerFor(hash)].join('\n');
    out.push({ path, line: loc.line, body, fix: { id: cause.id, old, new: fix.fixed, reason: fix.reason, hash } });
  }
  return out;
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
  return `${res.status}${detail}`;
}

/**
 * Post suggestions as review comments on the pull request. Never throws: every problem (fork pull
 * request, read-only token, a line GitHub does not see in the diff) becomes a note.
 * Returns { posted: [s], skipped: [{ suggestion, why }], notes: [string] }.
 */
export async function postSuggestions({
  token,
  repo,
  pr,
  commitId,
  suggestions,
  fetch = globalThis.fetch,
  apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com',
  verifyHead = true,
}) {
  const out = { posted: [], skipped: [], notes: [] };
  if (!suggestions?.length) return out;
  if (!token || !repo || !pr || !commitId) {
    out.notes.push('Suggestions were not posted as review comments: no token, repository, pull request number or head commit (they are posted on pull_request events only).');
    return out;
  }
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${repo}`;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'headcount',
  };
  try {
    // Existing review comments, so a rerun never posts the same suggestion twice.
    const existing = new Set();
    for (let page = 1; page <= 20; page++) {
      const res = await fetch(`${base}/pulls/${pr}/comments?per_page=100&page=${page}`, { headers });
      if (!res.ok) {
        out.notes.push(`Suggestions were not posted: listing review comments answered ${await apiError(res)}${QUIET_STATUSES.has(res.status) ? ' (a fork pull request or a token without pull-requests: write)' : ''}.`);
        return out;
      }
      const batch = await res.json();
      for (const c of batch ?? []) for (const m of String(c?.body ?? '').matchAll(MARKER_RE)) existing.add(m[1]);
      if (!Array.isArray(batch) || batch.length < 100) break;
    }

    for (const s of suggestions) {
      if (existing.has(s.fix.hash)) {
        out.skipped.push({ suggestion: s, why: 'already posted' });
        continue;
      }
      // The line must read the same on the pull request head, or the suggestion would edit
      // the wrong text (the job may have checked out a merge commit).
      if (verifyHead) {
        const res = await fetch(`${base}/contents/${s.path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(commitId)}`, {
          headers: { ...headers, accept: 'application/vnd.github.raw+json' },
        });
        if (!res.ok) {
          out.skipped.push({ suggestion: s, why: `head file not readable (${res.status})` });
          out.notes.push(`Suggestion for \`${s.path}:${s.line}\` not posted: reading the file on the head commit answered ${await apiError(res)}.`);
          continue;
        }
        const lines = (await res.text()).split(/\r?\n/);
        if ((lines[s.line - 1] ?? null) !== s.fix.old) {
          out.skipped.push({ suggestion: s, why: 'line differs on the head commit' });
          out.notes.push(`Suggestion for \`${s.path}:${s.line}\` not posted: that line reads differently on the head commit.`);
          continue;
        }
      }
      const res = await fetch(`${base}/pulls/${pr}/comments`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ body: s.body, commit_id: commitId, path: s.path, line: s.line, side: 'RIGHT' }),
      });
      if (res.ok) {
        out.posted.push(s);
        existing.add(s.fix.hash);
        continue;
      }
      const why = await apiError(res);
      out.skipped.push({ suggestion: s, why });
      out.notes.push(
        `Suggestion for \`${s.path}:${s.line}\` not posted: GitHub answered ${why}${QUIET_STATUSES.has(res.status) ? ' (a fork pull request, a token without pull-requests: write, or a line outside the diff)' : ''}.`,
      );
    }
  } catch (err) {
    out.notes.push(`Suggestions were not posted: ${err?.message ?? err}.`);
  }
  return out;
}

// ---- reporting --------------------------------------------------------------

/** Job summary section: each suggestion with its old and new line, and how posting went. */
export function suggestionsMarkdown(suggestions, outcome = null) {
  if (!suggestions?.length) return '';
  const md = ['### Suggested fix', ''];
  for (const s of suggestions) {
    md.push(`- \`${s.path}:${s.line}\` ${s.fix.reason}`);
    md.push('', '  ```diff', `  - ${s.fix.old}`, `  + ${s.fix.new}`, '  ```', '');
  }
  if (outcome) {
    if (outcome.posted.length) md.push(`Posted ${outcome.posted.length === 1 ? 'as a review comment' : `as ${outcome.posted.length} review comments`} on the pull request, one click to commit.`, '');
    const already = outcome.skipped.filter((x) => x.why === 'already posted').length;
    if (already) md.push(`${already === 1 ? 'One suggestion was' : `${already} suggestions were`} already on the pull request from an earlier run.`, '');
    for (const n of outcome.notes) md.push(`> ${n}`, '');
  }
  return md.join('\n');
}

/** Terminal lines for local mode. */
export function suggestionsText(suggestions) {
  if (!suggestions?.length) return 'No one-click fix: no cause is an exact, mechanical edit of a line this change added.';
  const lines = [`Suggested fix${suggestions.length === 1 ? '' : 'es'}:`];
  for (const s of suggestions) {
    lines.push(`  ${s.path}:${s.line}  ${s.fix.reason}`, `    - ${s.fix.old.trim()}`, `    + ${s.fix.new.trim()}`);
  }
  return lines.join('\n');
}

/** The working directory relative to the repository root, from the Action's environment. */
function workingDirectoryOf(cwd) {
  const root = process.env.GITHUB_WORKSPACE;
  if (!root) return '.';
  const rel = relative(resolve(root), resolve(cwd)).replace(/\\/g, '/');
  return rel && !rel.startsWith('..') ? rel : '.';
}

/**
 * After `headcount run`: build suggestions, post them when a pull request and token are given,
 * and append the summary section. Never changes the exit code.
 */
export async function suggestAfterRun(result, opts = {}) {
  if (!result || result.passed) return { suggestions: [], outcome: null };
  const cwd = resolve(opts.cwd ?? '.');
  const diff = loadDiff({ diffFile: opts.diffFile, base: opts.base, cwd });
  const suggestions = buildSuggestions(result, diff, { workingDirectory: opts.workingDirectory ?? workingDirectoryOf(cwd) });
  let outcome = null;
  if (suggestions.length && opts.post) {
    outcome = await postSuggestions({
      token: opts.token ?? process.env.HEADCOUNT_GITHUB_TOKEN,
      repo: opts.repo,
      pr: opts.pr,
      commitId: opts.commitId,
      suggestions,
      fetch: opts.fetch,
    });
  }
  if (opts.summaryFile && suggestions.length) {
    try {
      appendFileSync(opts.summaryFile, `${suggestionsMarkdown(suggestions, outcome)}\n`);
    } catch {
      // the summary is a convenience
    }
  }
  return { suggestions, outcome };
}

const HELP = `headcount suggest  One-click fixes for a failed run, printed (local mode) or posted.

  --result <file>          a run's result.json (default .headcount/run/result.json)
  --experiment <file>      the experiment export, for trait value fixes (default .headcount/experiment.json)
  --diff-file <patch>      read the change from a patch file
  --base <ref>             or compare with a git ref
  --cwd <dir>              the app's folder (default: current directory)
  --working-directory <d>  the app's folder relative to the repository root, prefixed to paths
  --summary <file>         append the "Suggested fix" section
  --json                   print the suggestions as JSON

Posting as review comments happens in the Action (input suggestions, default true).
`;

export async function suggestCommand(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      result: { type: 'string' },
      experiment: { type: 'string' },
      'diff-file': { type: 'string' },
      base: { type: 'string' },
      cwd: { type: 'string' },
      'working-directory': { type: 'string' },
      summary: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const cwd = resolve(values.cwd ?? '.');
  const resultFile = resolve(cwd, values.result ?? '.headcount/run/result.json');
  if (!existsSync(resultFile)) {
    console.error(`headcount suggest: ${resultFile} not found (pass --result).`);
    return 2;
  }
  const result = JSON.parse(readFileSync(resultFile, 'utf8'));
  const specFile = resolve(cwd, values.experiment ?? '.headcount/experiment.json');
  const spec = result.spec ?? (existsSync(specFile) ? JSON.parse(readFileSync(specFile, 'utf8')) : undefined);
  const diff = loadDiff({ diffFile: values['diff-file'] ? resolve(values['diff-file']) : undefined, base: values.base, cwd });
  const suggestions = buildSuggestions(result, diff, { workingDirectory: values['working-directory'] ?? workingDirectoryOf(cwd), spec });
  if (values.summary && suggestions.length) appendFileSync(values.summary, `${suggestionsMarkdown(suggestions)}\n`);
  if (values.json) console.log(JSON.stringify(suggestions, null, 1));
  else console.log(suggestionsText(suggestions));
  return 0;
}
