// headcount mutate: mutation testing for a Flagsmith experiment.
//
// It plants the fault classes from Flagsmith's troubleshooting list into the app's own code, one
// call site at a time, runs the full check (`headcount run`) against each mutant in a scratch copy
// of the app, and reports how many of them the check catches:
//
//   event-rename       a call that sends a metric event sends a near miss of its name instead
//   identify-late      identify() moves to just after the experiment flag is read
//   drop-flush         a flushEvents() / close() that sends buffered events is removed
//   trait-key          the trait key an audience segment matches on is renamed where it is set
//   trait-value-case   the trait value the segment matches changes case where it is set
//   timestamp-seconds  a server-side event post sends its timestamp in seconds
//
// Sites are found with the same lexer and call readers as `headcount lint` (src/lint.mjs). Every
// mutant changes one site; a site that cannot be changed mechanically and safely is skipped with
// the reason. A mutant is killed when the check fails (exit 1), survives when it passes (exit 0),
// and is an error when the check could not run (exit 2); errors never count as killed.
//
// Flagsmith boots once and every mutant reuses it: each run seeds its own organisation, project,
// environment and experiment on the shared instance, with fresh tracer identities.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, symlinkSync, appendFileSync } from 'node:fs';
import { join, resolve, extname, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { parser, collectFiles } from './lint.mjs';
import { CAUSES, segmentTraitKeys } from './causes.mjs';
import { validateSpec } from './spec.mjs';
import { c, HeadcountError, setColour, createLog, formatDuration } from './ui.mjs';

const { makeFile, buildContext, findCalls, resolveStrings, unwrap, enclosing, functionName, matchClose, splitTop, skipWs, endOfValue, READS } = parser;

export const OPERATORS = {
  'event-rename': {
    cause: 'event-name',
    title: 'Event renamed to a near miss',
    survived: 'The check stayed green with this event renamed. Either your tests never reach this call, or the event it sends is not one the check counts.',
  },
  'identify-late': {
    cause: 'identified-late',
    title: 'identify() moved after the flag read',
    survived: 'The check stayed green with the user identified after the flag is read. Either your tests never reach this flow, or the exposure is attributed some other way.',
  },
  'drop-flush': {
    cause: 'not-flushed',
    title: 'Flush of buffered events removed',
    survived: 'The check stayed green without this flush: the events still reached Flagsmith (a timer, another flush or a shutdown path sent them), or your tests never reach it. A user who leaves before the next flush can still lose them in production.',
  },
  'trait-key': {
    cause: 'outside-rollout',
    title: 'Audience trait key renamed',
    survived: 'The check stayed green with the audience trait renamed here. Your tests never identify users through this path, so a rename here would drop real users out of the audience unnoticed.',
  },
  'trait-value-case': {
    cause: 'outside-rollout',
    title: 'Audience trait value changes case',
    survived: 'The check stayed green with the trait value in a different case here. Your tests never reach this value, so users with it would fall out of the audience unnoticed.',
  },
  'timestamp-seconds': {
    cause: 'timestamp',
    title: 'Event timestamp sent in seconds',
    survived: 'The check stayed green with this timestamp in seconds. Your tests never send events through this post.',
  },
};

// ---- names ---------------------------------------------------------------------------------

/** A plausible near miss of an event name: snake_case to camelCase and back, else the first letter's case. */
export function nearMissName(name) {
  if (/[_\-.]/.test(name)) {
    const camel = name.replace(/[_\-.]+([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
    if (camel !== name) return camel;
  }
  if (/[a-z][A-Z]/.test(name)) return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const first = name[0];
  const flipped = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  return flipped === first ? `${name}_v2` : flipped + name.slice(1);
}

/** A plausible renamed trait key: snake_case to camelCase and back, else `<key>_code`. */
export function renamedTraitKey(key) {
  if (key.includes('_')) return key.replace(/_+([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
  if (/[a-z][A-Z]/.test(key)) return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return `${key}_code`;
}

// ---- line diff and patches -----------------------------------------------------------------

const splitLines = (text) => text.split('\n').map((l) => l.replace(/\r$/, ''));

/** Line operations from a to b: [{ op: ' '|'-'|'+', text, oldNo, newNo }]. */
export function lineDiff(aText, bText) {
  const a = splitLines(aText);
  const b = splitLines(bText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  if (am.length * bm.length > 4_000_000) throw new Error('change too large to diff');
  // LCS table on the changed middle only.
  const L = Array.from({ length: am.length + 1 }, () => new Uint32Array(bm.length + 1));
  for (let i = am.length - 1; i >= 0; i--) for (let j = bm.length - 1; j >= 0; j--) L[i][j] = am[i] === bm[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops = [];
  for (let k = 0; k < pre; k++) ops.push({ op: ' ', text: a[k] });
  let i = 0;
  let j = 0;
  while (i < am.length || j < bm.length) {
    if (i < am.length && j < bm.length && am[i] === bm[j]) {
      ops.push({ op: ' ', text: am[i] });
      i++;
      j++;
    } else if (i < am.length && (j >= bm.length || L[i + 1][j] >= L[i][j + 1])) ops.push({ op: '-', text: am[i++] });
    else ops.push({ op: '+', text: bm[j++] });
  }
  for (let k = a.length - suf; k < a.length; k++) ops.push({ op: ' ', text: a[k] });
  let o = 1;
  let n = 1;
  for (const x of ops) {
    x.oldNo = o;
    x.newNo = n;
    if (x.op !== '+') o++;
    if (x.op !== '-') n++;
  }
  return ops;
}

/** A unified diff (git style, paths relative to the app) for one file's change. */
export function unifiedPatch(rel, before, after, { context = 3 } = {}) {
  const ops = lineDiff(before, after);
  const changed = ops.map((x, k) => (x.op === ' ' ? -1 : k)).filter((k) => k >= 0);
  if (!changed.length) return '';
  const groups = [];
  for (const k of changed) {
    const g = groups.at(-1);
    if (g && k - g[1] <= context * 2) g[1] = k;
    else groups.push([k, k]);
  }
  const out = [`diff --git a/${rel} b/${rel}`, `--- a/${rel}`, `+++ b/${rel}`];
  for (const [s, e] of groups) {
    const from = Math.max(0, s - context);
    const to = Math.min(ops.length - 1, e + context);
    const slice = ops.slice(from, to + 1);
    const oldCount = slice.filter((x) => x.op !== '+').length;
    const newCount = slice.filter((x) => x.op !== '-').length;
    const oldStart = oldCount ? slice.find((x) => x.op !== '+').oldNo : slice[0].oldNo - 1;
    const newStart = newCount ? slice.find((x) => x.op !== '-').newNo : slice[0].newNo - 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const x of slice) out.push(`${x.op}${x.text}`);
  }
  return `${out.join('\n')}\n`;
}

/** Apply [start, end, replacement] edits to text (positions in the original). */
export function applyEdits(text, edits) {
  let out = text;
  for (const [s, e, r] of [...edits].sort((x, y) => y[0] - x[0])) out = out.slice(0, s) + r + out.slice(e);
  return out;
}

/**
 * Check a mutant changes exactly the intended lines: every removed line is one of `lines` (1-based,
 * in the original), every added line is one of `added`, and something changed.
 */
export function verifyMutant(before, after, { lines, added }) {
  const ops = lineDiff(before, after);
  const removed = ops.filter((x) => x.op === '-');
  const plus = ops.filter((x) => x.op === '+');
  if (!removed.length && !plus.length) return { ok: false, reason: 'the edit changed nothing' };
  const stray = removed.find((x) => !lines.includes(x.oldNo));
  if (stray) return { ok: false, reason: `the edit also changed line ${stray.oldNo}` };
  const extra = plus.find((x) => !added.includes(x.text));
  if (extra) return { ok: false, reason: `the edit added an unexpected line "${extra.text.trim()}"` };
  const missing = added.find((t) => !plus.some((x) => x.text === t));
  if (missing != null) return { ok: false, reason: `the intended line "${missing.trim()}" is absent` };
  // Braces, brackets and parentheses must still balance in the code view.
  const balance = (t) => {
    const { code } = makeFile('x', t);
    let d = 0;
    for (const ch of code) d += '([{'.includes(ch) ? 1 : ')]}'.includes(ch) ? -1 : 0;
    return d;
  };
  if (balance(before) !== balance(after)) return { ok: false, reason: 'the edit unbalanced the brackets' };
  return { ok: true, removed: removed.length, addedCount: plus.length };
}

// ---- finding sites -------------------------------------------------------------------------

const lineRange = (file, line) => [file.lineStarts[line - 1], (file.lineStarts[line] ?? file.text.length + 1) - 1];
const sameLine = (file, a, b) => file.lineOf(a) === file.lineOf(Math.max(a, b - 1));
const indentOf = (file, line) => /^[ \t]*/.exec(file.lineText(line))[0];
const eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');
const quoteOf = (file, a) => (["'", '"', '`'].includes(file.text[a]) ? file.text[a] : "'");
const KEYWORDS = new Set(['await', 'void', 'new', 'typeof', 'instanceof', 'in', 'of', 'this', 'true', 'false', 'null', 'undefined', 'async', 'function', 'return', 'yield', 'delete', 'super']);

/**
 * Is the call [exprStart .. close] a whole statement standing on its own line(s)?
 * Returns { ok, from, to } (1-based lines) or { ok: false, reason }.
 */
function standalone(file, call) {
  const { code } = file;
  const line = file.lineOf(call.pos);
  const [ls] = lineRange(file, line);
  const start = skipWs(code, ls);
  const lead = code.slice(start, call.pos);
  if (/^(\}\s*)?(if|for|while)\s*\(.*\)\s*(await\s+|void\s+)?([\w$]+\s*\??\.\s*)?$|^(\}\s*)?(else|do)\s+/.test(lead)) return { ok: false, reason: 'the call is the unbraced body of a condition or loop' };
  if (!/^(await\s+|void\s+)?([\w$]+\s*\??\.\s*)?$/.test(lead)) return { ok: false, reason: 'the call is part of a larger expression' };
  const endLine = file.lineOf(call.close);
  const [, le] = lineRange(file, endLine);
  const rest = code.slice(call.close + 1, le).trim();
  if (rest !== ';' && rest !== '') return { ok: false, reason: 'more code follows the call on the same line' };
  if (rest === '') {
    const next = code[skipWs(code, le + 1)];
    if (next && '([.`+-*/,?:'.includes(next)) return { ok: false, reason: 'the next line continues the expression' };
  }
  let k = start - 1;
  while (k >= 0 && /\s/.test(code[k])) k--;
  if (k >= 0 && !';{}'.includes(code[k])) {
    if (code[k] === ')') {
      const o = matchOpenBack(code, k);
      if (o >= 0 && /\b(if|for|while)\s*$/.test(code.slice(Math.max(0, o - 8), o))) return { ok: false, reason: 'the call is the unbraced body of a condition or loop' };
    } else if (/\b(else|do)$/.test(code.slice(Math.max(0, k - 4), k + 1))) return { ok: false, reason: 'the call is the unbraced body of else/do' };
    else if (file.lineOf(k) === line) return { ok: false, reason: 'the call shares its line with other code' };
    else if (!/[\w$)\]'"`]/.test(code[k]) || /=>$/.test(code.slice(k - 1, k + 1))) return { ok: false, reason: 'the call continues the previous line' };
  }
  return { ok: true, from: line, to: endLine };
}

function matchOpenBack(code, close) {
  let d = 0;
  for (let k = close; k >= 0; k--) {
    if (code[k] === ')') d++;
    else if (code[k] === '(' && --d === 0) return k;
  }
  return -1;
}

/** Object literals an expression produces: a literal, a const object, or a function returning one. */
function objectsOf(ctx, file, a, b, guard = 0) {
  [a, b] = unwrap(file, a, b);
  if (b <= a || guard > 5) return [];
  if (file.code[a] === '{') return [{ file, open: a }];
  const code = file.code.slice(a, b);
  const call = /^([\w$]+(?:\.[\w$]+)*)\s*\(/.exec(code);
  if (call && matchClose(file.code, a + call[0].length - 1) === b - 1) {
    const out = [];
    for (const def of ctx.defs.get(call[1].split('.').pop()) ?? []) for (const ret of def.returns) out.push(...objectsOf(ctx, def.file, ret[0], ret[1], guard + 1));
    return out;
  }
  const id = code.replace(/\s+/g, '');
  if (/^[\w$]+$/.test(id) && ctx.objects.has(id)) return [ctx.objects.get(id)];
  return [];
}

/** Properties of the object literal at `open` with this key: { keyRange, valueRange, shorthand, quoted }. */
function propertiesNamed(file, open, key) {
  const close = matchClose(file.code, open);
  const out = [];
  for (const [x, y] of splitTop(file.code, open + 1, close)) {
    const lit = file.stringAt.get(x);
    if (lit) {
      if (lit.value !== key) continue;
      const colon = skipWs(file.code, lit.end);
      if (file.code[colon] !== ':') continue;
      out.push({ keyRange: [lit.start, lit.end], valueRange: [skipWs(file.code, colon + 1), y], shorthand: false, quoted: file.text[lit.start] });
      continue;
    }
    const m = /^([\w$]+)\s*(:)?/.exec(file.code.slice(x, y));
    if (!m || m[1] !== key) continue;
    if (m[2]) out.push({ keyRange: [x, x + key.length], valueRange: [skipWs(file.code, x + m[0].length), y], shorthand: false, quoted: null });
    else if (x + key.length === y) out.push({ keyRange: [x, y], valueRange: [x, y], shorthand: true, quoted: null });
  }
  return out;
}

/** Identifiers a statement reads (not property names, not object keys, not keywords). */
function freeIdentifiers(code) {
  const ids = new Set();
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?!\s*:(?!:))/g)) if (!KEYWORDS.has(m[1])) ids.add(m[1]);
  return ids;
}

/** Names a function declares: its parameters and its own const/let/var/function names. */
function localNames(file, fn) {
  const names = new Set();
  if (fn[0] === 0) return names;
  const { code } = file;
  let k = fn[0] - 1;
  while (k >= 0 && /\s/.test(code[k])) k--;
  if (code[k] === '>' && code[k - 1] === '=') k -= 2;
  while (k >= 0 && /\s/.test(code[k])) k--;
  if (code[k] === ')') {
    const o = matchOpenBack(code, k);
    for (const m of code.slice(o + 1, k).matchAll(/(?<![\w$.:=])([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  } else {
    const m = /([\w$]+)$/.exec(code.slice(0, k + 1));
    if (m) names.add(m[1]);
  }
  const body = code.slice(fn[0], fn[1]);
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([^=;]+?)\s*=/g)) for (const id of m[1].matchAll(/[A-Za-z_$][\w$]*/g)) names.add(id[0]);
  for (const m of body.matchAll(/\bfunction\s*\*?\s*([\w$]+)/g)) names.add(m[1]);
  for (const m of body.matchAll(/\bcatch\s*\(\s*([\w$]+)/g)) names.add(m[1]);
  return names;
}

const isAsync = (file, fn) => fn[0] === 0 || /\basync\b[^{};]*$/.test(file.code.slice(Math.max(0, fn[0] - 300), fn[0]).split(/[;}]/).pop());

const innermostBlock = (file, pos) => file.blocks.filter((b) => b[0] < pos && pos < b[1]).sort((x, y) => x[1] - x[0] - (y[1] - y[0]))[0] ?? [0, file.code.length];

/**
 * Find every mutant for an experiment in the app's source.
 *   spec   the parsed experiment file
 *   files  [{ rel, text }] the app's source (collectFiles from lint.mjs)
 *   only   operator names to keep (default all)
 * Returns { mutants: [...], skipped: [{ operator, file, line, reason }], notes: [...] }.
 */
export function findMutants({ spec, files: raw, only = null }) {
  const files = raw.map((f) => makeFile(f.rel, f.text));
  const ctx = buildContext(files);
  const calls = (names) => files.flatMap((file) => findCalls(file, names).map((call) => ({ ...call, file })));
  const want = (op) => !only || only.includes(op);
  const mutants = [];
  const skipped = [];
  const notes = [];
  const skip = (operator, file, pos, reason) => skipped.push({ operator, file: file.rel, line: file.lineOf(pos), text: file.lineText(file.lineOf(pos)).trim(), reason });
  const seen = new Set();
  const add = (operator, file, pos, { edits, lines, added, description, detail }) => {
    const key = `${operator}:${file.rel}:${edits.map((e) => e.join(':')).join('|')}`;
    if (seen.has(key)) return;
    seen.add(key);
    const after = applyEdits(file.text, edits.map(([s, e, r]) => [s, e, r]));
    const check = verifyMutant(file.text, after, { lines, added });
    if (!check.ok) return skip(operator, file, pos, `the edit could not be verified: ${check.reason}`);
    mutants.push({
      operator,
      cause: OPERATORS[operator].cause,
      file: file.rel,
      line: file.lineOf(pos),
      text: file.lineText(file.lineOf(pos)).trim(),
      description,
      detail: detail ?? null,
      before: file.text,
      after,
      patch: unifiedPatch(file.rel, file.text, after),
    });
  };
  const replaceOnLine = (file, a, b, replacement) => {
    const line = file.lineOf(a);
    const [ls, le] = lineRange(file, line);
    const lineText = file.text.slice(ls, le).replace(/\r$/, '');
    const newLine = lineText.slice(0, a - ls) + replacement + lineText.slice(b - ls);
    return { edits: [[a, b, replacement]], lines: [line], added: [newLine] };
  };

  // Who the SDK is: receivers of the calls only an SDK makes (as lint reads it).
  const sdkReceivers = new Set();
  const tracks = calls(['trackEvent']);
  const identifies = calls(['identify']);
  for (const call of [...tracks, ...identifies, ...calls(['getExperimentFlag', 'init'])]) if (call.receiver) sdkReceivers.add(call.receiver);
  const isSdk = (call) => !call.receiver || sdkReceivers.has(call.receiver);
  const metricEvents = new Set((spec.metrics ?? []).map((m) => m.event));
  const feature = spec.feature?.name;

  // ---- event-rename ----
  if (want('event-rename')) {
    const site = (file, pos, a, b, kind) => {
      const r = resolveStrings(ctx, file, a, b);
      const names = [...new Set(r.values.map((v) => v.value))];
      if (!names.some((n) => metricEvents.has(n))) return;
      if (r.dynamic || names.length !== 1) {
        return skip('event-rename', file, pos, `the event name is ${r.dynamic ? 'computed at run time' : `one of ${names.join(', ')}`}, so one replacement would change more than the metric event`);
      }
      if (!sameLine(file, a, b)) return skip('event-rename', file, pos, 'the event name spans several lines');
      const name = names[0];
      const near = nearMissName(name);
      const q = quoteOf(file, a);
      const via = r.values[0].origin && (r.values[0].origin.file !== file.rel || r.values[0].origin.line !== file.lineOf(a)) ? ` (the name is set at ${r.values[0].origin.file}:${r.values[0].origin.line}; only this call changes)` : '';
      add('event-rename', file, pos, {
        ...replaceOnLine(file, a, b, `${q}${near}${q}`),
        description: `${kind} sends ${near} instead of ${name}${via}`,
        detail: { from: name, to: near },
      });
    };
    for (const t of tracks.filter(isSdk)) if (t.args.length) site(t.file, t.pos, ...t.args[0], 'trackEvent');
    const postFiles = files.filter((f) => f.strings.some((s) => /\/events\b/.test(s.value)) || /\/events\b/.test(f.text));
    for (const file of postFiles) {
      for (const m of file.code.matchAll(/(?<![\w$.])event\s*:\s*/g)) {
        const s = m.index + m[0].length;
        const [a, b] = unwrap(file, s, endOfValue(file.code, s));
        site(file, m.index, a, b, 'the event post');
      }
    }
  }

  // ---- identify-late ----
  if (want('identify-late') && feature) {
    const expReads = calls(READS).filter((r) => r.args.length && resolveStrings(ctx, r.file, ...r.args[0]).values.some((v) => v.value === feature));
    for (const r of expReads.filter((x) => x.file.node)) {
      skip('identify-late', r.file, r.pos, 'a server-side read passes the identity with the call itself; there is no separate identify() to move');
    }
    const clientReads = expReads.filter((x) => !x.file.node);
    for (const id of identifies.filter((i) => isSdk(i) && !i.file.node)) {
      const file = id.file;
      const sameFile = clientReads.filter((r) => r.file === file);
      if (!sameFile.length) {
        if (clientReads.length) skip('identify-late', file, id.pos, `the experiment flag is read in another file (${clientReads[0].file.rel}:${clientReads[0].file.lineOf(clientReads[0].pos)}); moving identify() across modules is not mechanical`);
        continue;
      }
      const idFn = enclosing(file, id.pos);
      // Same function: the first read after this identify. Otherwise the first read in another function.
      const read = sameFile.find((r) => enclosing(file, r.pos)[0] === idFn[0] && r.pos > id.pos) ?? sameFile.find((r) => enclosing(file, r.pos)[0] !== idFn[0]);
      if (!read) {
        skip('identify-late', file, id.pos, 'identify() already runs after every read of the experiment flag in its function');
        continue;
      }
      const stmt = standalone(file, id);
      if (!stmt.ok) {
        skip('identify-late', file, id.pos, `identify() cannot be moved: ${stmt.reason}`);
        continue;
      }
      const readStmt = (() => {
        const line = file.lineOf(read.pos);
        const end = file.lineOf(read.close);
        const [, le] = lineRange(file, end);
        const rest = file.code.slice(read.close + 1, le).trim();
        return rest === ';' || rest === '' ? { ok: true, line: end } : { ok: false, line };
      })();
      if (!readStmt.ok) {
        skip('identify-late', file, id.pos, `the flag read on line ${file.lineOf(read.pos)} is not a whole statement on its own line`);
        continue;
      }
      const readFn = enclosing(file, read.pos);
      const sameFn = readFn[0] === idFn[0];
      if (innermostBlock(file, read.pos)[0] !== (sameFn ? innermostBlock(file, id.pos)[0] : readFn[0])) {
        skip('identify-late', file, id.pos, `the flag read on line ${file.lineOf(read.pos)} sits inside a nested block`);
        continue;
      }
      const [sFrom] = lineRange(file, stmt.from);
      const [, sTo] = lineRange(file, stmt.to);
      const stmtCode = file.code.slice(skipWs(file.code, sFrom), sTo);
      if (!sameFn) {
        const locals = localNames(file, idFn);
        const uses = [...freeIdentifiers(stmtCode)].filter((x) => locals.has(x));
        if (uses.length) {
          skip('identify-late', file, id.pos, `identify() uses ${uses.join(', ')}, local to ${functionName(file, idFn)}, which ${functionName(file, readFn)} cannot see`);
          continue;
        }
        const shadow = [...freeIdentifiers(stmtCode)].filter((x) => localNames(file, readFn).has(x));
        if (shadow.length) {
          skip('identify-late', file, id.pos, `${functionName(file, readFn)} declares its own ${shadow.join(', ')}, so the moved call would read a different value`);
          continue;
        }
        if (/\bawait\b/.test(stmtCode) && !isAsync(file, readFn)) {
          skip('identify-late', file, id.pos, `identify() is awaited and ${functionName(file, readFn)} is not async`);
          continue;
        }
      }
      const eol = eolOf(file.text);
      const moved = [];
      for (let l = stmt.from; l <= stmt.to; l++) moved.push(file.lineText(l));
      const baseIndent = indentOf(file, stmt.from);
      const targetIndent = indentOf(file, readStmt.line);
      const reindented = moved.map((t) => (t.startsWith(baseIndent) ? targetIndent + t.slice(baseIndent.length) : t));
      const [delFrom] = lineRange(file, stmt.from);
      const delTo = file.lineStarts[stmt.to] ?? file.text.length;
      const insertAt = file.lineStarts[readStmt.line] ?? file.text.length;
      const lines = [];
      for (let l = stmt.from; l <= stmt.to; l++) lines.push(l);
      add('identify-late', file, id.pos, {
        edits: [
          [delFrom, delTo, ''],
          [insertAt, insertAt, reindented.join(eol) + eol],
        ],
        lines,
        added: reindented,
        description: `identify() moves from ${functionName(file, idFn)} line ${stmt.from} to just after the flag read on line ${file.lineOf(read.pos)}${sameFn ? '' : ` in ${functionName(file, readFn)}`}`,
        detail: { readLine: file.lineOf(read.pos), sameFunction: sameFn },
      });
    }
    if (!identifies.some((i) => isSdk(i) && !i.file.node) && clientReads.length) notes.push('identify-late: the browser code never calls identify(), so there is nothing to move.');
  }

  // ---- drop-flush ----
  if (want('drop-flush')) {
    for (const f of calls(['flushEvents', 'flush', 'close']).filter((x) => x.receiver && sdkReceivers.has(x.receiver))) {
      const stmt = standalone(f.file, f);
      if (!stmt.ok) {
        skip('drop-flush', f.file, f.pos, `${f.receiver}.${f.method}() cannot be removed on its own: ${stmt.reason}`);
        continue;
      }
      const lines = [];
      for (let l = stmt.from; l <= stmt.to; l++) lines.push(l);
      const [s] = lineRange(f.file, stmt.from);
      const e = f.file.lineStarts[stmt.to] ?? f.file.text.length;
      add('drop-flush', f.file, f.pos, {
        edits: [[s, e, '']],
        lines,
        added: [],
        description: `${f.receiver}.${f.method}() removed from ${functionName(f.file, enclosing(f.file, f.pos))}`,
      });
    }
  }

  // ---- traits the audience segment matches on ----
  const audience = spec.experiment?.rollout?.audience;
  const segs = (audience?.segments ?? []).map((name) => (spec.segments ?? []).find((s) => s.name === name)).filter(Boolean);
  const traitKeys = [...new Set(segs.flatMap((s) => segmentTraitKeys(s)).filter((k) => !k.startsWith('$.')))];
  if ((want('trait-key') || want('trait-value-case')) && traitKeys.length) {
    // Where the code sets traits: identify(id, traits), server reads with traits, setTraits({...}).
    const sites = [
      ...identifies.filter(isSdk).map((i) => ({ call: i, arg: i.args[1] })),
      ...calls(['getExperimentFlag']).filter((r) => r.file.node && r.args.length >= 3).map((r) => ({ call: r, arg: r.args[2] })),
      ...calls(['getIdentityFlags']).map((r) => ({ call: r, arg: r.args[1] })),
      ...calls(['setTraits']).filter(isSdk).map((r) => ({ call: r, arg: r.args[0] })),
    ].filter((s) => s.arg);
    const props = [];
    const propSeen = new Set();
    for (const { call, arg } of sites) {
      for (const obj of objectsOf(ctx, call.file, ...arg)) {
        for (const key of traitKeys) {
          for (const p of propertiesNamed(obj.file, obj.open, key)) {
            const id = `${obj.file.rel}:${p.keyRange[0]}`;
            if (propSeen.has(id)) continue;
            propSeen.add(id);
            props.push({ ...p, key, file: obj.file, via: call });
          }
        }
      }
    }
    for (const st of calls(['setTrait']).filter(isSdk)) {
      if (st.args.length < 2) continue;
      const lit = st.file.stringAt.get(st.args[0][0]);
      if (!lit || lit.end !== st.args[0][1] || !traitKeys.includes(lit.value)) continue;
      props.push({ keyRange: [lit.start, lit.end], valueRange: st.args[1], shorthand: false, quoted: st.file.text[lit.start], key: lit.value, file: st.file, via: st, setTrait: true });
    }
    if (!props.length) notes.push(`trait-key, trait-value-case: no call sets the audience trait${traitKeys.length === 1 ? '' : 's'} ${traitKeys.join(', ')} by a key lint can read.`);
    for (const p of props) {
      const { file } = p;
      const viaLoc = `${p.via.method}() on ${p.via.file.rel}:${p.via.file.lineOf(p.via.pos)}`;
      if (want('trait-key')) {
        const to = renamedTraitKey(p.key);
        let repl;
        let range = p.keyRange;
        if (p.shorthand) repl = `${to}: ${p.key}`;
        else if (p.quoted) repl = `${p.quoted}${to}${p.quoted}`;
        else repl = to;
        if (!sameLine(file, ...range)) skip('trait-key', file, range[0], 'the trait key spans several lines');
        else add('trait-key', file, range[0], { ...replaceOnLine(file, ...range, repl), description: `trait ${p.key} is set as ${to} (used by ${viaLoc})`, detail: { from: p.key, to } });
      }
      if (want('trait-value-case')) {
        const conds = segs.flatMap((s) => {
          const out = [];
          const walk = (rules) => {
            for (const r of rules ?? []) {
              for (const cnd of r.conditions ?? []) if (cnd.property === p.key) out.push(cnd);
              walk(r.rules);
            }
          };
          walk(s.rules);
          return out;
        });
        const values = conds.filter((cnd) => ['EQUAL', 'IN'].includes(cnd.operator)).flatMap((cnd) => (cnd.operator === 'IN' ? String(cnd.value).split(',') : [String(cnd.value)])).map((v) => v.trim()).filter((v) => /[a-zA-Z]/.test(v));
        if (!values.length) {
          skip('trait-value-case', file, p.keyRange[0], `the segment does not match ${p.key} with EQUAL or IN on a value with letters`);
          continue;
        }
        const upper = values.every((v) => v === v.toUpperCase());
        const lower = values.every((v) => v === v.toLowerCase());
        if (!upper && !lower) {
          skip('trait-value-case', file, p.keyRange[0], `the segment's values for ${p.key} mix upper and lower case`);
          continue;
        }
        const fn = upper ? 'toLowerCase' : 'toUpperCase';
        const [a, b] = p.shorthand ? p.valueRange : unwrap(file, ...p.valueRange);
        if (!sameLine(file, a, b)) {
          skip('trait-value-case', file, a, 'the trait value spans several lines');
          continue;
        }
        const lit = file.stringAt.get(a);
        if (lit && lit.end === b) {
          const flipped = upper ? lit.value.toLowerCase() : lit.value.toUpperCase();
          if (flipped === lit.value || /[\\${}]/.test(lit.value)) {
            skip('trait-value-case', file, a, `the literal ${JSON.stringify(lit.value)} has no letters to change`);
            continue;
          }
          const q = file.text[a];
          add('trait-value-case', file, a, { ...replaceOnLine(file, a, b, `${q}${flipped}${q}`), description: `trait ${p.key} is set to ${JSON.stringify(flipped)} instead of ${JSON.stringify(lit.value)} (used by ${viaLoc})`, detail: { literal: true } });
          continue;
        }
        const expr = file.code.slice(a, b).replace(/\s+/g, '');
        if (!/^[A-Za-z_$][\w$]*(\??\.[A-Za-z_$][\w$]*)*$/.test(expr)) {
          skip('trait-value-case', file, a, `the value of ${p.key} is computed (${file.text.slice(a, b).trim()}); changing its case would evaluate it twice`);
          continue;
        }
        const src = file.text.slice(a, b);
        const wrapped = `(typeof ${src} === 'string' ? ${src}.${fn}() : ${src})`;
        add('trait-value-case', file, a, {
          ...replaceOnLine(file, a, b, p.shorthand ? `${p.key}: ${wrapped}` : wrapped),
          description: `trait ${p.key} is sent ${upper ? 'lower' : 'upper'}-cased: ${src}.${fn}() (used by ${viaLoc})`,
          detail: { literal: false },
        });
      }
    }
  } else if (want('trait-key') || want('trait-value-case')) notes.push('trait-key, trait-value-case: the experiment has no audience segment that reads a trait.');

  // ---- timestamp-seconds ----
  if (want('timestamp-seconds')) {
    const postFiles = files.filter((f) => f.strings.some((s) => /\/events\b/.test(s.value)) || /\/events\b/.test(f.text));
    let any = false;
    for (const file of postFiles) {
      for (const m of file.code.matchAll(/(?<![\w$.])timestamp\s*:\s*/g)) {
        any = true;
        const s = m.index + m[0].length;
        const [a, b] = unwrap(file, s, endOfValue(file.code, s));
        const expr = file.text.slice(a, b);
        if (/\/\s*1000\b|\/\s*1e3\b/.test(expr)) {
          skip('timestamp-seconds', file, a, 'the timestamp is already divided by 1000');
          continue;
        }
        if (!/Date\.now\s*\(\s*\)|\.getTime\s*\(\s*\)|\.valueOf\s*\(\s*\)/.test(expr)) {
          skip('timestamp-seconds', file, a, `the timestamp (${expr.trim()}) is not a millisecond clock read lint can see`);
          continue;
        }
        if (!sameLine(file, a, b)) {
          skip('timestamp-seconds', file, a, 'the timestamp spans several lines');
          continue;
        }
        add('timestamp-seconds', file, a, { ...replaceOnLine(file, a, b, `Math.floor((${expr}) / 1000)`), description: `the event timestamp is sent in seconds: Math.floor((${expr}) / 1000)` });
      }
    }
    if (!any) notes.push('timestamp-seconds: no server-side event post sets a timestamp field.');
  }

  for (const op of Object.keys(OPERATORS)) {
    if (want(op) && !mutants.some((m) => m.operator === op) && !skipped.some((s) => s.operator === op) && !notes.some((n) => n.startsWith(op) || n.includes(` ${op}`) || n.includes(`${op},`))) notes.push(`${op}: no site found.`);
  }
  const counter = {};
  for (const m of mutants) {
    counter[m.operator] = (counter[m.operator] ?? 0) + 1;
    m.id = `${m.operator}-${counter[m.operator]}`;
  }
  return { mutants, skipped, notes, files: files.map((f) => f.rel) };
}

// ---- running mutants -----------------------------------------------------------------------

const COPY_SKIP = /[\\/](node_modules|\.git|\.run|test-results|playwright-report)([\\/]|$)/;

/** A scratch copy of the app outside any repository, sharing its node_modules. */
export function copyApp(app, dir) {
  rmSync(dir, { recursive: true, force: true });
  cpSync(app, dir, { recursive: true, filter: (src) => !COPY_SKIP.test(src.slice(app.length)) });
  if (existsSync(join(app, 'node_modules'))) symlinkSync(join(app, 'node_modules'), join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return dir;
}

/** Write the mutant into the copy and prove it landed: the file holds exactly the mutated text. */
export function plantMutant(dir, mutant) {
  const path = join(dir, mutant.file);
  if (readFileSync(path, 'utf8') !== mutant.before) throw new Error(`${mutant.file} in the copy differs from the source the mutant was made from`);
  writeFileSync(path, mutant.after);
  const now = readFileSync(path, 'utf8');
  if (now !== mutant.after) throw new Error(`${mutant.file} did not take the mutation`);
  const added = lineDiff(mutant.before, now).filter((x) => x.op === '+').map((x) => x.text);
  const missing = added.find((t) => !now.includes(t));
  if (missing) throw new Error(`${mutant.file}: "${missing.trim()}" is absent after the edit`);
  // A syntax check for plain JavaScript; TypeScript is left to the app's own build.
  if (['.js', '.mjs', '.cjs'].includes(extname(path))) {
    const r = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`the mutant does not parse: ${(r.stderr || '').trim().split('\n').slice(0, 4).join(' ')}`);
  }
  return path;
}

const statusOf = (r) => (r.status === 'killed' ? c.green('killed') : r.status === 'survived' ? c.red('survived') : c.yellow(r.status));

/**
 * Run every mutant. Boots Flagsmith once, runs the unmutated app first (it must pass), then each
 * mutant in its own scratch copy. Returns the report object written to mutate.json.
 */
export async function mutate(opts) {
  const started = Date.now();
  const log = createLog({ quiet: opts.quiet, start: started });
  const cwd = resolve(opts.cwd ?? process.cwd());
  const experimentFile = resolve(cwd, opts.experiment ?? '.headcount/experiment.json');
  if (!existsSync(experimentFile)) throw new HeadcountError(`No experiment file at ${experimentFile}.`, 'Run `headcount export` once to write it, or pass --experiment.');
  const spec = validateSpec(JSON.parse(readFileSync(experimentFile, 'utf8')), experimentFile);
  const only = opts.only ? String(opts.only).split(',').map((x) => x.trim()).filter(Boolean) : null;
  for (const op of only ?? []) if (!OPERATORS[op]) throw new HeadcountError(`Unknown mutation operator "${op}".`, `Known operators: ${Object.keys(OPERATORS).join(', ')}.`);
  if (!opts.list && !opts.testCommand && opts.driver !== 'http') throw new HeadcountError('No test command.', 'Pass --test-command "npx playwright test", or --driver http.');
  const files = collectFiles(cwd, { src: opts.src?.length ? opts.src : ['.'] });
  const found = findMutants({ spec, files, only });
  if (opts.ids) {
    const ids = String(opts.ids).split(',').map((x) => x.trim()).filter(Boolean);
    const unknown = ids.filter((id) => !found.mutants.some((m) => m.id === id));
    if (unknown.length) throw new HeadcountError(`No mutant ${unknown.join(', ')}.`, 'Run with --list to see the mutant ids.');
    found.mutants = found.mutants.filter((m) => ids.includes(m.id));
  }
  const driver = opts.driver === 'http' ? 'http' : 'tests';
  const report = {
    experiment: spec.experiment.name,
    feature: spec.feature.name,
    driver,
    testCommand: driver === 'http' ? null : opts.testCommand ?? null,
    operators: only ?? Object.keys(OPERATORS),
    mutants: found.mutants.map(({ before, after, ...m }) => ({ ...m, status: 'pending' })),
    skipped: found.skipped,
    notes: found.notes,
    baseline: null,
    timing: {},
  };
  const outDir = resolve(opts.outDir ?? join(cwd, '.run', 'mutate'));
  mkdirSync(outDir, { recursive: true });
  for (const m of found.mutants) {
    mkdirSync(join(outDir, m.id), { recursive: true });
    writeFileSync(join(outDir, m.id, 'mutant.patch'), m.patch);
  }
  log.step(`${c.bold('Headcount mutate')}: ${found.mutants.length} mutants of ${spec.experiment.name} (${spec.feature.name}), ${found.skipped.length} sites skipped`);
  if (opts.list || !found.mutants.length) {
    report.listOnly = Boolean(opts.list);
    writeReports(report, outDir, opts);
    return report;
  }

  const { bootFlagsmith } = await import('./boot.mjs');
  const { run } = await import('./run.mjs');
  const port = opts.port ?? 8300;
  const scratch = mkdtempSync(join(tmpdir(), 'headcount-mutate-'));
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  // The copies sit in the temp folder, which may be inside a git working tree (a home folder
  // under git): stop git, in the test command or anything it starts, from looking upward.
  process.env.GIT_CEILING_DIRECTORIES = scratch;
  let stack = null;
  const onSignal = async () => {
    log.warn('interrupted: tearing down the shared Flagsmith');
    if (stack && !opts.keep) await stack.down().catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  // On a loaded machine the shared Flagsmith can close a connection mid-request (fetch failed,
  // UND_ERR_SOCKET). That is no verdict on the mutant, so such a run is retried, up to twice,
  // after Flagsmith answers its health check again. Every retry is recorded in the report.
  const socketError = (err) => /fetch failed/.test(err?.message ?? '') && /UND_ERR_SOCKET|ECONNRESET|EPIPE|other side closed/i.test(`${err?.cause?.code ?? ''} ${err?.cause?.message ?? ''}`);
  const healthy = async () => {
    const { waitHealthy } = await import('./flagsmith.mjs');
    await waitHealthy(stack.url, { timeoutMs: 120_000 }).catch(() => {});
  };
  const runOne = async (label, dir, extra = {}) => {
    await healthy();
    let r = await runOnce(label, dir, extra);
    const attempts = [];
    while (r.error && socketError(r.error) && attempts.length < 2) {
      attempts.push(`attempt ${attempts.length + 1} failed after ${formatDuration(r.ms)} with fetch failed (${r.error.cause?.code ?? 'socket'})`);
      log.detail(`retrying: ${attempts.at(-1)}`);
      await new Promise((res) => setTimeout(res, 5000));
      await healthy();
      r = await runOnce(label, dir, extra);
    }
    return attempts.length ? { ...r, retried: attempts.join('; ') } : r;
  };
  const runOnce = async (label, dir, extra = {}) => {
    const runId = `m${randomBytes(3).toString('hex')}`;
    const t = Date.now();
    const base = {
      cwd: dir,
      experiment: relative(cwd, experimentFile),
      testCommand: opts.testCommand,
      driver: opts.driver,
      journey: opts.journey,
      port,
      proxyPort: port + 1,
      minPerArm: opts.minPerArm,
      workers: opts.workers,
      quiet: true,
      runId,
      outDir: join(outDir, label, 'run'),
      stack,
      seedEmail: `mutate-${runId}@headcount.invalid`,
      dashboardScreenshot: false,
      ...extra,
    };
    try {
      const result = await run(base);
      return { result, ms: Date.now() - t, runId };
    } catch (err) {
      return { error: err, ms: Date.now() - t, runId };
    }
  };
  try {
    let t = Date.now();
    log.step(`booting open-source Flagsmith once on port ${port}; every mutant reuses it`);
    stack = await bootFlagsmith({ port, project: opts.project ?? 'headcount-mutate', image: opts.image, preMigrated: opts.preMigrated ?? 'auto', taskMode: 'sync', log });
    report.timing.boot = Date.now() - t;
    log.detail(`Flagsmith ${stack.version} healthy in ${formatDuration(report.timing.boot)}`);
    report.flagsmithVersion = stack.version;

    if (!opts.skipBaseline) {
      log.step('baseline: the unmutated app must pass the check first');
      const dir = copyApp(cwd, join(scratch, 'baseline'));
      const r = await runOne('baseline', dir);
      rmSync(dir, { recursive: true, force: true });
      report.baseline = r.error
        ? { status: 'error', ms: r.ms, error: r.error.message }
        : { status: r.result.passed ? 'passed' : 'failed', ms: r.ms, timing: r.result.timing, causes: r.result.causes.map((x) => x.id) };
      log.detail(`baseline ${report.baseline.status} in ${formatDuration(r.ms)}`);
      if (report.baseline.status !== 'passed') {
        report.aborted = `The unmutated app does not pass the check (${report.baseline.status}${report.baseline.error ? `: ${report.baseline.error}` : ''}), so no mutant result would mean anything. Fix the baseline, then run mutate again.`;
        writeReports(report, outDir, opts);
        return report;
      }
    }

    for (const [i, m] of found.mutants.entries()) {
      const row = report.mutants[i];
      log.step(`[${i + 1}/${found.mutants.length}] ${m.id}: ${m.file}:${m.line} ${m.description}`);
      const dir = join(scratch, m.id);
      try {
        copyApp(cwd, dir);
        plantMutant(dir, m);
      } catch (err) {
        Object.assign(row, { status: 'error', error: `could not plant the mutant: ${err.message}`, ms: 0 });
        log.warn(row.error);
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const r = await runOne(m.id, dir, { diffFile: join(outDir, m.id, 'mutant.patch') });
      rmSync(dir, { recursive: true, force: true });
      row.ms = r.ms;
      row.runId = r.runId;
      if (r.retried) row.retried = r.retried;
      if (r.error) {
        const why = r.error.cause ? ` (${r.error.cause.code ?? r.error.cause.message ?? r.error.cause})` : '';
        Object.assign(row, { status: 'error', error: r.error.message + why + (r.error.hint ? ` (${r.error.hint})` : ''), stack: String(r.error.stack ?? '').split('\n').slice(0, 8).join('\n') });
      } else {
        const causes = r.result.causes ?? [];
        Object.assign(row, {
          status: r.result.passed ? 'survived' : 'killed',
          bootToVerdictMs: r.result.timing?.total ?? null,
          causes: causes.map((x) => x.id),
          causeNamed: r.result.passed ? null : causes.some((x) => x.id === m.cause),
          firstCause: causes[0] ? { id: causes[0].id, title: causes[0].title, location: causes[0].location ?? null } : null,
          failing: r.result.passed ? [] : r.result.verdict.rows.filter((x) => x.status === 'fail').map((x) => `${x.arm}: ${x.text}`).slice(0, 4),
        });
      }
      log.detail(`${statusOf(row)}${row.causeNamed === true ? ', named the cause' : row.causeNamed === false ? `, causes named: ${row.causes.join(', ') || 'none'}` : ''}${row.error ? `: ${row.error}` : ''} (${formatDuration(row.ms)})`);
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (ceiling == null) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    if (stack) {
      if (opts.keep) log.warn(`--keep: Flagsmith left running at ${stack.url} (docker compose -p ${stack.project} down -v to remove)`);
      else {
        const t = Date.now();
        log.step('tearing down the shared Flagsmith');
        await stack.down();
        report.timing.teardown = Date.now() - t;
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
  report.timing.total = Date.now() - started;
  writeReports(report, outDir, opts);
  return report;
}

// ---- reports -------------------------------------------------------------------------------

export function score(report) {
  const killed = report.mutants.filter((m) => m.status === 'killed');
  const survived = report.mutants.filter((m) => m.status === 'survived');
  const errors = report.mutants.filter((m) => m.status === 'error');
  return { killed: killed.length, survived: survived.length, errors: errors.length, measured: killed.length + survived.length, named: killed.filter((m) => m.causeNamed).length };
}

export function headline(report) {
  const s = score(report);
  return `Your tests catch ${s.killed} of ${s.measured} ways this experiment can silently break.`;
}

const ms = (x) => (x == null ? 'n/a' : formatDuration(x));
const mdEsc = (s) => String(s).replace(/\|/g, '\\|');

export function mutateMarkdown(report) {
  const s = score(report);
  const out = [];
  if (report.aborted) return ['## Headcount mutate could not score this experiment', '', report.aborted, ''].join('\n');
  if (report.listOnly || !report.mutants.length) {
    out.push(`## Headcount mutate: ${report.mutants.length} mutants found (not run)`, '');
  } else {
    out.push(`## Headcount mutate: ${headline(report)}`, '');
    out.push(`${s.killed} killed (the check failed${s.killed ? `, and named the planted cause on ${s.named} of them` : ''}), ${s.survived} survived (the check passed)${s.errors ? `, ${s.errors} could not run and are not counted` : ''}. Experiment: ${report.experiment} (${report.feature}). Driver: ${report.driver === 'http' ? 'HTTP journeys' : `\`${report.testCommand}\``}.`, '');
  }
  const survivors = report.mutants.filter((m) => m.status === 'survived');
  if (survivors.length) {
    out.push('### Survivors: changes your tests would let through', '');
    for (const m of survivors) {
      out.push(`- **\`${m.file}:${m.line}\`** (${m.operator}): ${m.description}.`, `  ${OPERATORS[m.operator].survived}`);
    }
    out.push('');
  }
  const rows = report.mutants;
  if (rows.length) {
    out.push('| Mutant | Site | What changed | Result | Cause named | Time |', '|---|---|---|---|---|--:|');
    const order = { survived: 0, error: 1, killed: 2, pending: 3 };
    for (const m of [...rows].sort((x, y) => order[x.status] - order[y.status])) {
      const named = m.status !== 'killed' ? 'n/a' : m.causeNamed ? `yes: ${CAUSES[m.cause]}` : `no (${m.causes?.join(', ') || 'none'})`;
      out.push(`| ${m.id} | \`${m.file}:${m.line}\` | ${mdEsc(m.description)} | ${m.status === 'error' ? `error: ${mdEsc(m.error)}` : m.status} | ${mdEsc(named)} | ${ms(m.ms)} |`);
    }
    out.push('');
  }
  if (report.skipped.length) {
    out.push('<details><summary>Sites skipped (not mutated)</summary>', '');
    for (const k of report.skipped) out.push(`- ${k.operator} at \`${k.file}:${k.line}\`: ${k.reason}.`);
    out.push('', '</details>', '');
  }
  if (report.notes.length) {
    out.push(...report.notes.map((n) => `- ${n}`), '');
  }
  const retried = report.mutants.filter((m) => m.retried);
  if (retried.length) out.push(...retried.map((m) => `- ${m.id} was retried after a closed connection to Flagsmith: ${m.retried}. The table shows the last attempt.`), '');
  if (report.timing.total != null) {
    out.push(
      `Flagsmith ${report.flagsmithVersion ?? ''} booted once in ${ms(report.timing.boot)} and was reused by every mutant.${report.baseline ? ` Baseline (unmutated app): ${report.baseline.status} in ${ms(report.baseline.ms)}.` : ''} Mutants ran one after another. Total ${ms(report.timing.total)}.`,
      '',
    );
  }
  return out.join('\n');
}

export function mutateTerminal(report) {
  const s = score(report);
  const out = [];
  if (report.aborted) return `${c.red('headcount mutate:')} ${report.aborted}`;
  const pad = (x, n) => String(x).padEnd(n);
  out.push('');
  out.push(`  ${pad('Mutant', 20)} ${pad('Site', 34)} ${pad('Result', 9)} ${pad('Cause named', 12)} Time`);
  const order = { survived: 0, error: 1, killed: 2, pending: 3 };
  for (const m of [...report.mutants].sort((x, y) => order[x.status] - order[y.status])) {
    const status = m.status === 'killed' ? c.green(pad('killed', 9)) : m.status === 'survived' ? c.red(pad('survived', 9)) : c.yellow(pad(m.status, 9));
    out.push(`  ${pad(m.id, 20)} ${pad(`${m.file}:${m.line}`, 34)} ${status} ${pad(m.status === 'killed' ? (m.causeNamed ? 'yes' : 'no') : '', 12)} ${m.ms != null ? ms(m.ms) : ''}`);
    out.push(c.grey(`  ${' '.repeat(20)} ${m.description}${m.error ? `: ${m.error}` : ''}`));
  }
  if (report.skipped.length) out.push('', c.grey(`  ${report.skipped.length} sites skipped; see mutate.md for the reasons.`));
  out.push('');
  if (report.listOnly || !report.mutants.length) out.push(`  ${report.mutants.length} mutants found; not run (--list).`);
  else out.push(`  ${c.bold(headline(report))}${s.errors ? c.yellow(` (${s.errors} could not run and are not counted)`) : ''}`);
  return out.join('\n');
}

function writeReports(report, outDir, opts) {
  writeFileSync(join(outDir, 'mutate.json'), JSON.stringify({ headline: report.listOnly || report.aborted ? null : headline(report), score: score(report), ...report }, null, 1));
  const md = mutateMarkdown(report);
  writeFileSync(join(outDir, 'mutate.md'), md);
  if (opts.summaryFile) appendFileSync(opts.summaryFile, md);
}

// ---- the command ---------------------------------------------------------------------------

export const MUTATE_HELP = `${c.bold('mutate')}  Mutation testing for the experiment: plants each known fault class into your own
        code, one call site at a time, runs the full check against every mutant, and reports
        how many the check catches. Needs Docker, like \`headcount run\`.
  headcount mutate --test-command "npx playwright test" [options]
  --cwd <dir>            the app (default: current directory)
  --experiment <file>    default .headcount/experiment.json
  --test-command <cmd>   the app's end-to-end tests (Playwright driver)
  --driver http          use .headcount/journey.json instead of a test command
  --journey <file>       journey file for --driver http
  --only <op,op>         operators to run: ${Object.keys(OPERATORS).join(', ')}
  --ids <id,id>          only these mutants (ids as --list prints them, e.g. drop-flush-2)
  --list                 find and print the mutants (writes their patches), run nothing
  --out-dir <dir>        where mutate.json, mutate.md and each mutant's patch go (default .run/mutate)
  --workers <n>          parallel test workers inside each run
  --min-per-arm <n>      tracers per arm in each run (default 15)
  --port <n>             host port for Flagsmith (default 8300); the proxy uses port+1
  --image <ref>          Flagsmith image
  --skip-baseline        do not run the unmutated app first (by default it must pass)
  --keep                 leave Flagsmith running afterwards
  --summary <file>       append mutate.md (the Action passes $GITHUB_STEP_SUMMARY)
  --json                 print mutate.json instead of the table
  Exit 0 every mutant killed, 1 a mutant survived, 2 could not run (or the baseline failed).
`;

export async function mutateCommand(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        cwd: { type: 'string' },
        experiment: { type: 'string' },
        'test-command': { type: 'string' },
        driver: { type: 'string' },
        journey: { type: 'string' },
        only: { type: 'string' },
        ids: { type: 'string' },
        list: { type: 'boolean' },
        'out-dir': { type: 'string' },
        workers: { type: 'string' },
        'min-per-arm': { type: 'string' },
        port: { type: 'string' },
        image: { type: 'string' },
        'skip-baseline': { type: 'boolean' },
        keep: { type: 'boolean' },
        summary: { type: 'string' },
        json: { type: 'boolean' },
        quiet: { type: 'boolean' },
        'no-color': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    console.error(`headcount mutate: ${err.message}\n`);
    console.log(MUTATE_HELP);
    return 2;
  }
  if (values['no-color'] || values.json) setColour(false);
  if (values.help) {
    console.log(MUTATE_HELP);
    return 0;
  }
  try {
    const report = await mutate({
      cwd: values.cwd,
      experiment: values.experiment,
      testCommand: values['test-command'],
      driver: values.driver,
      journey: values.journey,
      only: values.only,
      ids: values.ids,
      list: values.list,
      outDir: values['out-dir'],
      workers: values.workers ? Number(values.workers) : undefined,
      minPerArm: values['min-per-arm'] ? Number(values['min-per-arm']) : undefined,
      port: values.port ? Number(values.port) : Number(process.env.HEADCOUNT_PORT ?? 8300),
      image: values.image,
      skipBaseline: values['skip-baseline'],
      keep: values.keep,
      summaryFile: values.summary,
      quiet: values.quiet,
      project: process.env.HEADCOUNT_COMPOSE_PROJECT ? `${process.env.HEADCOUNT_COMPOSE_PROJECT}-mutate` : undefined,
    });
    if (values.json) console.log(JSON.stringify({ headline: report.listOnly || report.aborted ? null : headline(report), score: score(report), ...report }, null, 1));
    else process.stdout.write(`${mutateTerminal(report)}\n`);
    if (report.aborted) return 2;
    if (report.listOnly) return 0;
    const s = score(report);
    if (!s.measured) return 2;
    return s.survived ? 1 : 0;
  } catch (err) {
    if (err instanceof HeadcountError) {
      console.error(`\n${c.red('headcount mutate:')} ${err.message}`);
      if (err.hint) console.error(`${c.grey('next:')} ${err.hint}`);
    } else console.error(err);
    return 2;
  }
}

