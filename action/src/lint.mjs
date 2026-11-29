// headcount lint: a static pre-flight over the app's source and the committed experiment file.
//
// It reads the code, never runs it, and needs no Docker and no Flagsmith, so it answers in
// seconds. It looks for the causes on Flagsmith's troubleshooting list
// (docs: experimentation/run-an-experiment, "Troubleshooting") that leave a mark in the source:
//
//   event-name         every metric's event is sent with that exact name; near misses named
//   identified-late    identify() runs after the experiment flag is read in the same function
//   unidentified       no identify() at all; logout()/reset() before a tracked event; a
//                      conditional identify()
//   not-flushed        a function that records events with no flush after it, where the SDK
//                      batches them
//   timestamp          server-side event posts that send seconds instead of milliseconds
//   batch-size         event metadata built from images or base64 (with a size estimate)
//   unkeyed-variation  a variation in the export with no key; a split naming no variation
//   outside-rollout    traits the audience segment reads that the app never sets
//
// Lint is a first opinion. It cannot see what Flagsmith actually counts (a connected warehouse,
// the rollout, names computed at run time, the order of calls across functions); the full check,
// `headcount run`, is the verdict.

import { readFileSync, readdirSync, statSync, existsSync, appendFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, extname, basename, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { CAUSES, closestEventName, segmentTraitKeys } from './causes.mjs';
import { loadDiff, findInDiff } from './diff.mjs';
import { validateSpec } from './spec.mjs';
import { c, HeadcountError, setColour } from './ui.mjs';
import { lintWithoutExport, SOURCE_ONLY_NOTE } from './lint-source.mjs';

const EXPOSURE = '$flag_exposure';
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.run', 'dist', 'build', 'out', 'coverage', 'vendor', '.next', '.nuxt',
  'test', 'tests', '__tests__', 'e2e', 'fixtures', 'playwright-report', 'test-results', '.headcount',
]);
// Bundles (a minified three.js build, say) are not the app's instrumentation and are slow to scan.
const MAX_BYTES = 400 * 1024;
const BATCH_LIMIT = 2 * 1024 * 1024;

const READS = ['getExperimentFlag', 'getValue', 'hasFeature', 'getFeatureValue', 'isFeatureEnabled', 'getFlag'];
const NODE_SDK = /['"](@flagsmith\/nodejs|flagsmith-nodejs)['"]/;
const HEAVY = /toDataURL|readAsDataURL|\bbtoa\s*\(|base64|innerHTML|outerHTML|getImageData|FileReader|\.arrayBuffer\s*\(|new\s+Blob\b/;
const LIFECYCLE = /addEventListener\s*\(\s*['"](pagehide|beforeunload|visibilitychange|unload)['"]/;

export const RULES = {
  'metric-event-not-sent': 'A metric event is never sent',
  'event-near-miss': 'An event name is a near miss of a metric event',
  'identify-after-read': 'identify() runs after the experiment flag is read',
  'never-identified': 'The app never identifies the user',
  'conditional-identify': 'identify() only runs on some paths',
  'reset-before-event': 'The identity is dropped before an event is tracked',
  'no-flush': 'Events are not flushed after they are recorded',
  'timestamp-seconds': 'Event timestamps are in seconds',
  'large-payload': 'An event carries a large payload',
  'unkeyed-variation': 'A variation has no key',
  'split-unknown-key': 'The split names a key no variation has',
  'trait-not-set': 'The audience reads a trait the app does not set',
  'flag-never-read': 'The experiment flag is never read',
};

// ---- a small lexer -------------------------------------------------------------------------

const unescapeJs = (s) => s.replace(/\\(u\{?[0-9a-fA-F]+\}?|x[0-9a-fA-F]{2}|.)/gs, (m, e) => {
  if (e[0] === 'u') return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16));
  if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
  return { n: '\n', t: '\t', r: '\r' }[e] ?? e;
});

/**
 * Blank out comments and the insides of strings, templates and regex literals (newlines kept),
 * so structure (calls, braces, commas) can be read from `code` with positions that match `text`.
 * `strings` lists every plain literal (quoted, or a template with no ${}) with its value.
 */
export function scanSource(text) {
  const n = text.length;
  const out = text.split('');
  const strings = [];
  const tplStack = [];
  let depth = 0;
  let i = 0;
  let prev = '';
  let word = '';
  const REGEX_AFTER = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
  const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);
  const blank = (a, b) => {
    for (let k = a; k < b; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  const template = (j) => {
    const start = j;
    while (j < n) {
      if (text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text[j] === '`') {
        blank(start, j);
        return { end: j + 1, closed: true };
      }
      if (text[j] === '$' && text[j + 1] === '{') {
        blank(start, j + 2);
        tplStack.push(depth);
        return { end: j + 2, closed: false };
      }
      j++;
    }
    blank(start, n);
    return { end: n, closed: true };
  };
  while (i < n) {
    const ch = text[i];
    const nx = text[i + 1];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '/' && nx === '/') {
      let j = text.indexOf('\n', i);
      if (j < 0) j = n;
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && nx === '*') {
      let j = text.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && text[j] !== ch && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      strings.push({ start: i, end: j + 1, value: unescapeJs(text.slice(i + 1, j)) });
      blank(i + 1, j);
      i = j + 1;
      prev = 'a';
      word = '';
      continue;
    }
    if (ch === '`') {
      const r = template(i + 1);
      if (r.closed) strings.push({ start: i, end: r.end, value: unescapeJs(text.slice(i + 1, r.end - 1)) });
      i = r.end;
      prev = 'a';
      word = '';
      continue;
    }
    if (ch === '}' && tplStack.length && tplStack[tplStack.length - 1] === depth) {
      tplStack.pop();
      out[i] = ' ';
      i = template(i + 1).end;
      prev = 'a';
      word = '';
      continue;
    }
    if (ch === '/' && (prev === '' || REGEX_AFTER.has(prev) || REGEX_WORDS.has(word))) {
      let j = i + 1;
      let cls = false;
      while (j < n && text[j] !== '\n') {
        const d = text[j];
        if (d === '\\') {
          j += 2;
          continue;
        }
        if (d === '[') cls = true;
        else if (d === ']') cls = false;
        else if (d === '/' && !cls) break;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      while (i < n && /[a-z]/i.test(text[i])) i++;
      prev = 'a';
      word = '';
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    if (/[\w$]/.test(ch)) {
      let j = i;
      while (j < n && /[\w$]/.test(text[j])) j++;
      word = text.slice(i, j);
      prev = 'a';
      i = j;
      continue;
    }
    prev = ch;
    word = '';
    i++;
  }
  return { code: out.join(''), strings };
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = { ')': '(', ']': '[', '}': '{' };

function matchClose(code, open) {
  const o = code[open];
  const cl = OPEN[o];
  let d = 0;
  for (let k = open; k < code.length; k++) {
    if (code[k] === o) d++;
    else if (code[k] === cl && --d === 0) return k;
  }
  return code.length - 1;
}

function matchOpen(code, close) {
  const cl = code[close];
  const o = CLOSE[cl];
  let d = 0;
  for (let k = close; k >= 0; k--) {
    if (code[k] === cl) d++;
    else if (code[k] === o && --d === 0) return k;
  }
  return -1;
}

const skipWs = (code, k) => {
  while (k < code.length && /\s/.test(code[k])) k++;
  return k;
};
const backWs = (code, k) => {
  while (k >= 0 && /\s/.test(code[k])) k--;
  return k;
};

/** Split [a, b) at top-level commas (or another separator) of the code view. */
function splitTop(code, a, b, sepChar = ',') {
  const parts = [];
  let d = 0;
  let s = a;
  for (let k = a; k < b; k++) {
    const ch = code[k];
    if (OPEN[ch]) d++;
    else if (CLOSE[ch]) d--;
    else if (ch === sepChar && d === 0) {
      parts.push([s, k]);
      s = k + 1;
    }
  }
  parts.push([s, b]);
  return parts.map(([x, y]) => trimRange(code, x, y)).filter(([x, y]) => y > x);
}

function trimRange(code, a, b) {
  while (a < b && /\s/.test(code[a])) a++;
  while (b > a && /\s/.test(code[b - 1])) b--;
  return [a, b];
}

// ---- files ---------------------------------------------------------------------------------

function makeFile(rel, text) {
  const { code, strings } = scanSource(text);
  const lineStarts = [0];
  for (let k = 0; k < text.length; k++) if (text[k] === '\n') lineStarts.push(k + 1);
  const file = {
    rel,
    text,
    code,
    strings,
    stringAt: new Map(strings.map((s) => [s.start, s])),
    lineStarts,
    node: NODE_SDK.test(text),
  };
  file.lineOf = (pos) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  file.lineText = (line) => text.slice(lineStarts[line - 1], (lineStarts[line] ?? text.length + 1) - 1).replace(/\r$/, '');
  file.loc = (pos) => {
    const line = file.lineOf(pos);
    return { file: rel, line, text: file.lineText(line).trim() };
  };
  file.functions = functionRanges(code);
  file.blocks = blockRanges(code);
  return file;
}

const FLAGSMITH_MODULE = /flagsmith/i;

/** Local names a binding list introduces: `a, { b as c, type D }`, `* as ns`, `{ x: y }`. */
function boundNames(list) {
  const out = [];
  for (let part of list.replace(/[{}]/g, ',').split(',')) {
    part = part.trim().replace(/^type\s+/, '');
    if (!part) continue;
    const m = /(?:\bas|:)\s*([\w$]+)\s*$/.exec(part) ?? /^\*?\s*([\w$]+)$/.exec(part);
    if (m) out.push(m[1]);
  }
  return out;
}

/** The names bound to the Flagsmith SDK in one file (see "Who is the SDK" in lintSources). */
function sdkNamesIn(file) {
  const { code } = file;
  const names = new Set(['flagsmith']);
  const fromFlagsmith = (quotePos) => FLAGSMITH_MODULE.test(file.stringAt.get(quotePos)?.value ?? '');
  for (const m of code.matchAll(/\bimport\s+(?:type\s+)?([\w$\s,{}*]+?)\s*from\s*(?=['"])/g)) {
    if (fromFlagsmith(m.index + m[0].length)) for (const n of boundNames(m[1])) names.add(n);
  }
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(\{[^{}]*\}|[\w$]+)\s*=\s*require\s*\(\s*(?=['"])/g)) {
    if (fromFlagsmith(m.index + m[0].length)) for (const n of boundNames(m[1])) names.add(n);
  }
  for (const m of code.matchAll(/\b([\w$]+)\s*(?::[^=\n;]*)?=\s*(?:await\s+)?(?:createFlagsmithInstance\s*\(|new\s+Flagsmith\b|useFlagsmith\s*\()/g)) names.add(m[1]);
  for (const m of code.matchAll(/(\{[^{}]*\})\s*=\s*(?:await\s+)?(?:createFlagsmithInstance|useFlagsmith)\s*\(/g)) for (const n of boundNames(m[1])) names.add(n);
  return names;
}

function isFunctionBrace(code, o) {
  const k = backWs(code, o - 1);
  if (code[k] === '>' && code[k - 1] === '=') return true;
  if (code[k] !== ')') return false;
  const open = matchOpen(code, k);
  if (open < 0) return false;
  let w = backWs(code, open - 1);
  const e = w + 1;
  while (w >= 0 && /[\w$]/.test(code[w])) w--;
  const kw = code.slice(w + 1, e);
  return !['if', 'for', 'while', 'switch', 'catch', 'with', 'await'].includes(kw);
}

function functionRanges(code) {
  const ranges = [];
  const stack = [];
  for (let k = 0; k < code.length; k++) {
    if (code[k] === '{') stack.push(k);
    else if (code[k] === '}') {
      const o = stack.pop();
      if (o != null && isFunctionBrace(code, o)) ranges.push([o, k]);
    }
  }
  return ranges;
}

/** Brace blocks opened by `if (...)`, `else`, `&&`-guards are read from these. */
function blockRanges(code) {
  const ranges = [];
  const stack = [];
  for (let k = 0; k < code.length; k++) {
    if (code[k] === '{') stack.push(k);
    else if (code[k] === '}') {
      const o = stack.pop();
      if (o != null) ranges.push([o, k]);
    }
  }
  return ranges;
}

function enclosing(file, pos) {
  let best = [0, file.code.length];
  for (const r of file.functions) if (r[0] < pos && pos < r[1] && r[1] - r[0] < best[1] - best[0]) best = r;
  return best;
}

function functionName(file, range) {
  if (range[0] === 0) return 'top-level code';
  const before = file.code.slice(Math.max(0, range[0] - 200), range[0]);
  const m =
    /function\s*\*?\s*([\w$]+)\s*\([^()]*\)\s*$/.exec(before) ??
    /([\w$]+)\s*=\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*=>\s*$/.exec(before) ??
    /([\w$]+)\s*\([^()]*\)\s*$/.exec(before);
  return m ? `${m[1]}()` : 'this function';
}

const IGNORED = (rel, exclude) => exclude.some((x) => rel === x || rel.startsWith(x.endsWith('/') ? x : `${x}/`));

/** The app's source files, relative to cwd with forward slashes. */
export function collectFiles(cwd, { src = ['.'], exclude = [] } = {}) {
  const out = [];
  const seen = new Set();
  const visit = (abs) => {
    const rel = relative(cwd, abs).split(sep).join('/') || '.';
    if (seen.has(rel) || IGNORED(rel, exclude)) return;
    seen.add(rel);
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      if (rel !== '.' && SKIP_DIRS.has(basename(abs))) return;
      for (const name of readdirSync(abs)) visit(join(abs, name));
      return;
    }
    const name = basename(abs);
    if (!CODE_EXT.has(extname(name)) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || /\.min\.js$/.test(name) || /\.d\.[cm]?ts$/.test(name)) return;
    if (st.size > MAX_BYTES) return;
    out.push({ rel, text: readFileSync(abs, 'utf8') });
  };
  for (const s of src) visit(resolve(cwd, s));
  return out;
}

// ---- reading calls and values --------------------------------------------------------------

/**
 * `name(args) {` with no receiver is a method definition. So is the TypeScript form
 * `name(args): ReturnType {`, when the name starts a class or object member (after `{`, `,`,
 * `;`, `}`, or a modifier such as `async`, `static`, `public`). `after` is the first non-blank
 * position after the `)`. A ternary (`c ? f(x) : y`) or a `case f(x):` does not start a member.
 */
function isMethodDefinition(code, start, after) {
  if (code[after] === '{') return true;
  if (code[after] !== ':') return false;
  if (!/^[^;=()]*\{/.test(code.slice(after + 1, after + 300))) return false;
  return /(^|[,{;}]|\b(?:async|static|public|private|protected|override|readonly|get|set))\s*$/.test(code.slice(Math.max(0, start - 40), start));
}

/** Calls of the named methods/functions: { method, receiver, pos, open, close, args: [[a,b]] }. */
function findCalls(file, names) {
  const re = new RegExp(`(?:([\\w$]+)\\s*\\??\\.\\s*)?\\b(${names.join('|')})\\s*\\(`, 'g');
  const calls = [];
  for (const m of file.code.matchAll(re)) {
    const before = file.code.slice(Math.max(0, m.index - 12), m.index);
    if (/\bfunction\s*\*?\s*$/.test(before)) continue;
    const open = m.index + m[0].length - 1;
    const close = matchClose(file.code, open);
    const after = skipWs(file.code, close + 1);
    if (!m[1] && isMethodDefinition(file.code, m.index, after)) continue; // a definition, not a call
    const pos = m[1] ? m.index + m[0].indexOf(m[2]) : m.index;
    calls.push({ method: m[2], receiver: m[1] ?? null, pos, open, close, args: splitTop(file.code, open + 1, close) });
  }
  return calls;
}

function unwrap(file, a, b) {
  [a, b] = trimRange(file.code, a, b);
  for (;;) {
    const aw = /^(await|void)\s+/.exec(file.code.slice(a, b));
    if (aw) {
      a = skipWs(file.code, a + aw[0].length);
      continue;
    }
    if (file.code[a] === '(' && matchClose(file.code, a) === b - 1) {
      [a, b] = trimRange(file.code, a + 1, b - 1);
      continue;
    }
    return [a, b];
  }
}

/** A top-level `cond ? x : y` in [a, b): positions of ? and : or null. */
function ternary(code, a, b) {
  let d = 0;
  for (let k = a; k < b; k++) {
    const ch = code[k];
    if (OPEN[ch]) d++;
    else if (CLOSE[ch]) d--;
    else if (d === 0 && ch === '?' && code[k + 1] !== '.' && code[k + 1] !== '?' && code[k - 1] !== '?') {
      let nest = 0;
      let e = 0;
      for (let j = k + 1; j < b; j++) {
        const cj = code[j];
        if (OPEN[cj]) e++;
        else if (CLOSE[cj]) e--;
        else if (e === 0 && cj === '?' && code[j + 1] !== '.' && code[j + 1] !== '?' && code[j - 1] !== '?') nest++;
        else if (e === 0 && cj === ':') {
          if (nest === 0) return { q: k, colon: j };
          nest--;
        }
      }
      return null;
    }
  }
  return null;
}

/**
 * The string values an expression can take: { values: [{ value, origin, branch }], dynamic }.
 * Follows literals, constants (`const X = '...'`, `X.key` in const objects), ternaries, || and ??.
 */
function resolveStrings(ctx, file, a, b, guard = 0) {
  [a, b] = unwrap(file, a, b);
  const none = { values: [], dynamic: true };
  if (b <= a || guard > 6) return none;
  const lit = file.stringAt.get(a);
  if (lit && lit.end === b) return { values: [{ value: lit.value, origin: file.loc(a) }], dynamic: false };
  const t = ternary(file.code, a, b);
  if (t) {
    const cond = file.text.slice(a, t.q).trim();
    const x = resolveStrings(ctx, file, t.q + 1, t.colon, guard + 1);
    const y = resolveStrings(ctx, file, t.colon + 1, b, guard + 1);
    const tag = (r, when) => r.values.map((v) => ({ ...v, branch: v.branch ?? `${when}${cond}` }));
    return { values: [...tag(x, ''), ...tag(y, 'not ')], dynamic: x.dynamic || y.dynamic };
  }
  for (const op of ['||', '??']) {
    const parts = splitOp(file.code, a, b, op);
    if (parts.length > 1) {
      const rs = parts.map(([x, y]) => resolveStrings(ctx, file, x, y, guard + 1));
      return { values: rs.flatMap((r) => r.values), dynamic: rs.some((r) => r.dynamic) };
    }
  }
  const expr = file.code.slice(a, b).replace(/\s+/g, '');
  if (/^[\w$]+(\.[\w$]+)*$/.test(expr)) {
    const hit = ctx.consts.get(expr) ?? ctx.consts.get(expr.split('.').slice(-2).join('.')) ?? ctx.consts.get(expr.split('.').pop());
    if (hit) return { values: hit.map((h) => ({ value: h.value, origin: h.origin })), dynamic: false };
    // `const CONVERSION_EVENT = EVENTS.CHECKOUT_COMPLETED`: follow the name to the expression it
    // was set from (a member of a const object, here or in an imported module, or another const).
    const aliases = ctx.aliases?.get(expr) ?? [];
    const rs = aliases.map((al) => resolveStrings(ctx, al.file, al.a, al.b, guard + 1)).filter((r) => r.values.length);
    if (rs.length) return { values: rs.flatMap((r) => r.values), dynamic: rs.some((r) => r.dynamic) };
  }
  return none;
}

function splitOp(code, a, b, op) {
  const parts = [];
  let d = 0;
  let s = a;
  for (let k = a; k < b - 1; k++) {
    const ch = code[k];
    if (OPEN[ch]) d++;
    else if (CLOSE[ch]) d--;
    else if (d === 0 && code.startsWith(op, k)) {
      parts.push([s, k]);
      s = k + op.length;
      k += op.length - 1;
    }
  }
  parts.push([s, b]);
  return parts;
}

/** Keys of an object literal whose `{` is at `o`. { keys:Set, partial } */
function objectKeys(ctx, file, o, guard) {
  const close = matchClose(file.code, o);
  const keys = new Set();
  let partial = false;
  for (const [x, y] of splitTop(file.code, o + 1, close)) {
    const code = file.code.slice(x, y);
    if (code.startsWith('...')) {
      const r = traitKeys(ctx, file, x + 3, y, guard + 1);
      if (r.keys) for (const k of r.keys) keys.add(k);
      partial ||= !r.keys || r.partial;
      continue;
    }
    const lit = file.stringAt.get(x);
    if (lit) {
      keys.add(lit.value);
      continue;
    }
    const m = /^([\w$]+)\s*(?::|\(|$)/.exec(code);
    if (m) keys.add(m[1]);
    else partial = true;
  }
  return { keys, partial, origin: file.loc(o) };
}

/** Trait keys an expression passes: an object literal, a function returning one, or a const. */
function traitKeys(ctx, file, a, b, guard = 0) {
  [a, b] = unwrap(file, a, b);
  if (b <= a || guard > 5) return { keys: null };
  if (file.code[a] === '{') return objectKeys(ctx, file, a, guard);
  const code = file.code.slice(a, b);
  const call = /^([\w$]+(?:\.[\w$]+)*)\s*\(/.exec(code);
  if (call && matchClose(file.code, a + call[0].length - 1) === b - 1) {
    const name = call[1].split('.').pop();
    const defs = ctx.defs.get(name) ?? [];
    const keys = new Set();
    let found = false;
    let partial = false;
    let origin = null;
    for (const def of defs) {
      for (const ret of def.returns) {
        const r = traitKeys(ctx, def.file, ret[0], ret[1], guard + 1);
        if (!r.keys) {
          partial = true;
          continue;
        }
        found = true;
        partial ||= r.partial;
        origin ??= r.origin;
        for (const k of r.keys) keys.add(k);
      }
    }
    return found ? { keys, partial, origin } : { keys: null };
  }
  const id = code.replace(/\s+/g, '');
  if (/^[\w$]+$/.test(id) && ctx.objects.has(id)) {
    const { file: f, open } = ctx.objects.get(id);
    return objectKeys(ctx, f, open, guard);
  }
  return { keys: null };
}

/** Constants, const objects and named functions across all files. */
function buildContext(files) {
  const consts = new Map();
  const objects = new Map();
  const defs = new Map();
  const aliases = new Map(); // name -> [{ file, a, b }]: `const NAME = OTHER` or `= OBJ.KEY`
  const addConst = (name, value, origin) => {
    if (!consts.has(name)) consts.set(name, []);
    if (!consts.get(name).some((v) => v.value === value)) consts.get(name).push({ value, origin });
  };
  // String members of an object literal at `open`, as `prefix.key` (nested objects too, so
  // `EVENTS.checkout.COMPLETED` resolves).
  const addMembers = (file, prefix, open, depth = 0) => {
    const { code } = file;
    const close = matchClose(code, open);
    for (const [x, y] of splitTop(code, open + 1, close)) {
      const kv = /^([\w$]+)\s*:\s*/.exec(code.slice(x, y)) ?? (file.stringAt.get(x) && /^\s*:\s*/.exec(code.slice(file.stringAt.get(x).end, y)) ? [null, file.stringAt.get(x).value] : null);
      if (!kv) continue;
      const vStart = skipWs(code, code.indexOf(':', x) + 1);
      const v = file.stringAt.get(vStart);
      if (v && /^\s*(as\s+const\s*)?$/.test(code.slice(v.end, y))) addConst(`${prefix}.${kv[1]}`, v.value, file.loc(vStart));
      else if (code[vStart] === '{' && depth < 3) addMembers(file, `${prefix}.${kv[1]}`, vStart, depth + 1);
    }
  };
  const addDef = (name, def) => {
    if (!defs.has(name)) defs.set(name, []);
    defs.get(name).push(def);
  };
  for (const file of files) {
    const { code } = file;
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*(?::\s*[\w$.<>[\]| ]+)?=\s*/g)) {
      const p = m.index + m[0].length;
      const lit = file.stringAt.get(p);
      if (lit && /^\s*(as\s+const\s*)?([;,)}\n]|$)/.test(code.slice(lit.end, lit.end + 12))) {
        addConst(m[1], lit.value, file.loc(p));
        continue;
      }
      if (code[p] === '{') {
        objects.set(m[1], { file, open: p });
        addMembers(file, m[1], p);
        continue;
      }
      const frozen = /^Object\.freeze\s*\(\s*/.exec(code.slice(p, p + 40));
      if (frozen && code[p + frozen[0].length] === '{') {
        objects.set(m[1], { file, open: p + frozen[0].length });
        addMembers(file, m[1], p + frozen[0].length);
        continue;
      }
      // const NAME = OTHER_NAME | OBJ.KEY: an alias resolveStrings() follows.
      const ref = /^[\w$]+(?:\s*\??\.\s*[\w$]+)*/.exec(code.slice(p, p + 200));
      if (ref && !/^(?:async|await|new|function|class|typeof|void)$/.test(ref[0]) && /^\s*(as\s+const\s*)?([;,)}\n]|$)/.test(code.slice(p + ref[0].length, p + ref[0].length + 12))) {
        if (!aliases.has(m[1])) aliases.set(m[1], []);
        aliases.get(m[1]).push({ file, a: p, b: p + ref[0].length });
        continue;
      }
      // const name = (args) => body | async x => body
      let k = p;
      const asy = /^async\s+/.exec(code.slice(k));
      if (asy) k += asy[0].length;
      if (code[k] === '(') k = matchClose(code, k) + 1;
      else {
        const id = /^[\w$]+/.exec(code.slice(k));
        if (!id) continue;
        k += id[0].length;
      }
      k = skipWs(code, k);
      if (!code.startsWith('=>', k)) continue;
      k = skipWs(code, k + 2);
      if (code[k] === '{') addDef(m[1], { file, body: [k, matchClose(code, k)], returns: returnsIn(file, k, matchClose(code, k)) });
      else {
        let e = k;
        if (code[k] === '(') e = matchClose(code, k) + 1;
        else while (e < code.length && !/[;\n]/.test(code[e])) e++;
        addDef(m[1], { file, body: [k, e], returns: [[k, e]] });
      }
    }
    for (const m of code.matchAll(/\bfunction\s*\*?\s*([\w$]+)\s*\(/g)) {
      const close = matchClose(code, m.index + m[0].length - 1);
      const brace = code.indexOf('{', close);
      if (brace < 0) continue;
      const end = matchClose(code, brace);
      addDef(m[1], { file, body: [brace, end], returns: returnsIn(file, brace, end) });
    }
  }
  return { consts, objects, defs, aliases };
}

function returnsIn(file, a, b) {
  const out = [];
  const re = /\breturn\b\s*/g;
  re.lastIndex = a;
  for (let m = re.exec(file.code); m && m.index < b; m = re.exec(file.code)) {
    // only returns of this function, not of a nested one
    if (enclosing(file, m.index)[0] !== a) continue;
    const s = m.index + m[0].length;
    let e = s;
    let d = 0;
    while (e < b) {
      const ch = file.code[e];
      if (OPEN[ch]) d++;
      else if (CLOSE[ch]) {
        if (d === 0) break;
        d--;
      } else if (d === 0 && (ch === ';' || ch === '\n')) break;
      e++;
    }
    out.push([s, e]);
  }
  return out;
}

// ---- the rules -----------------------------------------------------------------------------

/**
 * Lint in memory.
 *   spec      the parsed experiment file
 *   specFile  { rel, text } of the experiment file, for line numbers
 *   files     [{ rel, text }] the app's source
 *   diff      parsed diff lines (diff.mjs), optional; findings in the change get its line
 * Returns { findings, sent, files, dynamicEvents }.
 */
export function lintSources({ spec, specFile = null, files: raw, diff = [] }) {
  const files = raw.map((f) => makeFile(f.rel, f.text));
  const ctx = buildContext(files);
  const findings = [];
  const add = (rule, cause, level, message, location, change = null) => {
    findings.push({ rule, cause, level, title: RULES[rule], causeTitle: cause ? CAUSES[cause] : null, message, location, change });
  };
  // The diff line for a finding: an added line at the finding's own location, or one matching
  // the needles (a removed flushEvents call, say), via the cause finder's own diff search.
  // `within` = { file, range } prefers diff lines inside that function (a removed flush there).
  const changeFor = (location, needles, kinds = ['add', 'del'], within = null) => {
    if (!diff.length) return null;
    const sameAs = (d, rel) => rel && (d.file === rel || d.file.endsWith(`/${rel}`));
    const exact = location && diff.find((d) => d.kind === 'add' && sameAs(d, location.file) && d.line === location.line);
    let local = null;
    if (!exact && needles && within) {
      const [from, to] = [within.file.lineOf(within.range[0]), within.file.lineOf(within.range[1]) + 1];
      local = findInDiff(diff.filter((d) => sameAs(d, within.file.rel) && d.line >= from && d.line <= to), needles, { kinds });
    }
    const hit = exact ?? local ?? (needles ? findInDiff(diff, needles, { kinds }) : null);
    return hit ? { file: hit.file, line: hit.line, kind: hit.kind, text: hit.text.trim() } : null;
  };
  const calls = (names) => files.flatMap((file) => findCalls(file, names).map((call) => ({ ...call, file })));

  // Who is the SDK. Apps have their own trackEvent() (an analytics wrapper), and other SDKs have
  // an identify() (Amplitude, Segment), so a method name alone says nothing. Per file, the SDK is
  // a name bound to Flagsmith (sdkNamesIn): imported from a module whose path contains
  // "flagsmith", assigned from createFlagsmithInstance() / new Flagsmith(...) / require() of such
  // a module / useFlagsmith(), or literally `flagsmith`. A call with no receiver counts only when
  // its own name came from such a module (`import { trackEvent } from './lib/flagsmith'`).
  // Escape hatch: a receiver the experiment flag is read through (`sdk.getExperimentFlag(FLAG)`)
  // is the SDK in that file too, whatever it is called, so a client named `client` still counts.
  const tracks = calls(['trackEvent']);
  const reads = calls(READS);
  const identifies = calls(['identify']);
  const feature = spec.feature?.name;
  const expReads = reads.filter((r) => r.args.length && resolveStrings(ctx, r.file, ...r.args[0]).values.some((v) => v.value === feature));
  const sdkNames = new Map(files.map((file) => [file, sdkNamesIn(file)]));
  for (const r of expReads) if (r.receiver) sdkNames.get(r.file).add(r.receiver);
  const isSdk = (call) => sdkNames.get(call.file).has(call.receiver ?? call.method);

  // ---- event names ----
  const sent = new Map(); // name -> [{ file, line, kind, origin, branch }]
  const dynamicEvents = [];
  const noteSent = (name, entry) => {
    if (!sent.has(name)) sent.set(name, []);
    sent.get(name).push(entry);
  };
  for (const t of tracks) {
    if (!t.args.length) continue;
    const r = resolveStrings(ctx, t.file, ...t.args[0]);
    for (const v of r.values) noteSent(v.value, { ...t.file.loc(t.pos), kind: 'trackEvent', origin: v.origin, branch: v.branch ?? null });
    if (r.dynamic) dynamicEvents.push({ ...t.file.loc(t.pos), expr: t.file.text.slice(...t.args[0]) });
  }
  // Server-side posts to the events endpoint: `event: <name>` in a file that names that endpoint.
  const postFiles = files.filter((f) => f.strings.some((s) => /\/events\b/.test(s.value)) || /\/events\b/.test(f.text));
  for (const file of postFiles) {
    for (const m of file.code.matchAll(/(?<![\w$.])event\s*:\s*/g)) {
      const s = m.index + m[0].length;
      const e = endOfValue(file.code, s);
      const r = resolveStrings(ctx, file, s, e);
      for (const v of r.values) noteSent(v.value, { ...file.loc(m.index), kind: 'post', origin: v.origin, branch: v.branch ?? null });
    }
  }
  const metricEvents = (spec.metrics ?? []).map((m) => m.event);
  const reported = new Set();
  for (const metric of spec.metrics ?? []) {
    if (sent.has(metric.event)) continue;
    const near = closestEventName(metric.event, [...sent.keys()]);
    if (near) {
      reported.add(near);
      const site = sent.get(near)[0];
      const loc = site.origin ?? site;
      add(
        'metric-event-not-sent',
        'event-name',
        'error',
        `Metric "${metric.name}" counts the event ${metric.event}; no code sends it, and ${site.file}:${site.line} sends ${near} instead${site.origin && (site.origin.file !== site.file || site.origin.line !== site.line) ? ` (the value set at ${site.origin.file}:${site.origin.line})` : ''}, which ${describeDiff(metric.event, near)}. Flagsmith matches names exactly, so every conversion is lost.`,
        loc,
        changeFor(loc, [near], ['add']),
      );
    } else if (dynamicEvents.length) {
      add(
        'metric-event-not-sent',
        'event-name',
        'warning',
        `Metric "${metric.name}" counts the event ${metric.event}; no call sends it by a name lint can read. ${dynamicEvents.length} trackEvent call${dynamicEvents.length === 1 ? '' : 's'} pass${dynamicEvents.length === 1 ? 'es' : ''} a computed name (first: ${dynamicEvents[0].file}:${dynamicEvents[0].line}); the full run will tell.`,
        dynamicEvents[0],
        changeFor(dynamicEvents[0], null),
      );
    } else {
      add('metric-event-not-sent', 'event-name', 'error', `Metric "${metric.name}" counts the event ${metric.event}, and no code sends it.`, specFile ? { file: specFile.rel, line: lineOfText(specFile.text, `"${metric.event}"`), text: `"event": "${metric.event}"` } : null, changeFor(null, [metric.event], ['del']));
    }
  }
  const unmatched = [];
  for (const [name, sites] of sent) {
    if (metricEvents.includes(name) || name === EXPOSURE) continue;
    const near = closestEventName(name, metricEvents);
    if (!near) {
      unmatched.push(name);
      continue;
    }
    if (reported.has(name)) continue;
    const site = sites[0];
    const branch = site.branch ? ` It is sent on one branch only (when ${site.branch}), so one arm can stop converting while the others look healthy.` : '';
    add(
      'event-near-miss',
      'event-name',
      'error',
      `${site.file}:${site.line} sends ${name}, a near miss of the metric event ${near} that ${describeDiff(near, name)}. Flagsmith counts exact names only, so these conversions never reach the metric.${branch}`,
      { file: site.file, line: site.line, text: fileByRel(files, site.file).lineText(site.line).trim() },
      changeFor({ file: site.file, line: site.line }, [name], ['add']),
    );
  }

  // ---- identity ----
  const clientIdentifies = identifies.filter((i) => !i.file.node && isSdk(i));
  for (const read of expReads) {
    if (read.file.node) {
      const fn = enclosing(read.file, read.pos);
      const withIdentity = (read.method === 'getExperimentFlag' && read.args.length >= 2) || /getIdentityFlags\s*\(/.test(read.file.code.slice(fn[0], fn[1]));
      if (!withIdentity) add('never-identified', 'unidentified', 'error', `${read.method}(${feature}) on the server is called without an identity; Flagsmith records no exposure it can join to a user.`, read.file.loc(read.pos), changeFor(read.file.loc(read.pos), null));
      continue;
    }
    const fn = enclosing(read.file, read.pos);
    const inFn = clientIdentifies.filter((i) => i.file === read.file && i.pos > fn[0] && i.pos < fn[1]);
    const before = inFn.filter((i) => i.pos < read.pos);
    const after = inFn.filter((i) => i.pos > read.pos);
    if (!before.length && after.length) {
      const loc = read.file.loc(after[0].pos);
      add(
        'identify-after-read',
        'identified-late',
        'error',
        `In ${functionName(read.file, fn)}, identify() on line ${loc.line} runs after the experiment flag ${feature} is read on line ${read.file.lineOf(read.pos)}. The exposure is recorded for an anonymous user, so it never joins this user's conversions.`,
        loc,
        changeFor(loc, [/identify\s*\(/, /getExperimentFlag\s*\(/]),
      );
    } else if (!clientIdentifies.length) {
      const loc = read.file.loc(read.pos);
      add('never-identified', 'unidentified', 'error', `The experiment flag ${feature} is read here, and the app never calls identify(); Flagsmith cannot attribute the exposure or the conversions to a user.`, loc, changeFor(loc, [/identify\s*\(/], ['del', 'add']));
    }
  }
  if (feature && !expReads.length) {
    add('flag-never-read', null, 'warning', `No code reads the experiment flag ${feature} by a name lint can resolve, so no exposure would be recorded (or the name is computed at run time).`, specFile ? { file: specFile.rel, line: lineOfText(specFile.text, `"${feature}"`), text: `"name": "${feature}"` } : null);
  }
  for (const id of clientIdentifies) {
    const lineStart = id.file.lineStarts[id.file.lineOf(id.pos) - 1];
    const lead = id.file.code.slice(lineStart, id.pos);
    const block = id.file.blocks.filter((b) => b[0] < id.pos && id.pos < b[1]).sort((x, y) => x[1] - x[0] - (y[1] - y[0]))[0];
    let guarded = /\bif\s*\(.*\)\s*(await\s+)?[\w$.]*$|&&\s*(await\s+)?[\w$.]*$|\?\s*(await\s+)?[\w$.]*$/.test(lead.replace(/\s+$/, ''));
    if (!guarded && block && !id.file.functions.some((f) => f[0] === block[0])) {
      const k = backWs(id.file.code, block[0] - 1);
      if (id.file.code[k] === ')') {
        const o = matchOpen(id.file.code, k);
        guarded = /\bif\s*$/.test(id.file.code.slice(Math.max(0, o - 6), o));
      } else guarded = /\belse\s*$/.test(id.file.code.slice(Math.max(0, k - 5), k + 1));
    }
    if (guarded) {
      const loc = id.file.loc(id.pos);
      add('conditional-identify', 'unidentified', 'warning', `identify() runs only when a condition holds (${loc.text}). Users on the other path stay anonymous; if they can reach the experiment flag, Flagsmith cannot count them. The full run only sees this if the tests take that path.`, loc, changeFor(loc, null));
    }
  }
  // logout()/reset() before a tracked event in the same function, with no identify() between.
  const resets = calls(['logout', 'reset']).filter((r) => r.receiver && isSdk(r));
  for (const t of tracks) {
    if (!isSdk(t)) continue;
    const fn = enclosing(t.file, t.pos);
    const drop = resets.filter((r) => r.file === t.file && r.pos > fn[0] && r.pos < t.pos).pop();
    if (!drop) continue;
    if (identifies.some((i) => i.file === t.file && i.pos > drop.pos && i.pos < t.pos)) continue;
    const loc = t.file.loc(drop.pos);
    const ev = t.args.length ? t.file.text.slice(...t.args[0]).trim() : 'an event';
    add('reset-before-event', 'unidentified', 'error', `${drop.receiver}.${drop.method}() on line ${loc.line} runs before trackEvent(${ev}) on line ${t.file.lineOf(t.pos)} in ${functionName(t.file, fn)}; the event is sent with no identity and cannot join an exposure.`, loc, changeFor(loc, [/\b(logout|reset)\s*\(/]));
  }

  // ---- flush ----
  const flushes = calls(['flushEvents', 'flush', 'close']).filter(isSdk);
  const clientFiles = files.filter((f) => !f.node);
  const clientFlushAnywhere = flushes.some((f) => !f.file.node && f.method !== 'close');
  const lifecycleFlush = clientFiles.some((f) => LIFECYCLE.test(f.code + f.text) && /flushEvents|sendBeacon/.test(f.code));
  const producers = [...tracks.filter(isSdk), ...expReads];
  const byFn = new Map();
  for (const p of producers) {
    const fn = enclosing(p.file, p.pos);
    const key = `${p.file.rel}:${fn[0]}`;
    const prev = byFn.get(key);
    if (!prev || prev.call.pos < p.pos) byFn.set(key, { call: p, fn });
  }
  const nodeChecked = new Set();
  for (const { call, fn } of byFn.values()) {
    if (call.file.node) {
      if (nodeChecked.has(call.file.rel)) continue;
      nodeChecked.add(call.file.rel);
      if (!flushes.some((f) => f.file === call.file)) {
        const loc = call.file.loc(call.pos);
        add('no-flush', 'not-flushed', 'error', `${call.file.rel} records events with the server SDK and never calls close() or flushEvents(); events still buffered when the process exits are lost.`, loc, changeFor(loc, [/flushEvents|\.close\s*\(/], ['del', 'add']));
      }
      continue;
    }
    if (lifecycleFlush) continue;
    const flushedAfter = flushes.some((f) => f.file === call.file && f.pos > call.pos && f.pos < fn[1] && f.method !== 'close');
    if (flushedAfter) continue;
    const loc = call.file.loc(call.pos);
    const what = call.method === 'trackEvent' ? `trackEvent(${call.file.text.slice(...call.args[0]).trim()})` : `the exposure from ${call.method}(${feature})`;
    add(
      'no-flush',
      'not-flushed',
      clientFlushAnywhere ? 'warning' : 'error',
      `In ${functionName(call.file, fn)}, ${what} on line ${loc.line} is not followed by flushEvents(), and nothing flushes on pagehide. The SDK batches events on a timer, so a user who closes the tab or navigates away first loses them.`,
      loc,
      changeFor(loc, [/flushEvents|flushInterval/], ['del', 'add'], { file: call.file, range: fn }),
    );
  }

  // ---- timestamps on server-side posts ----
  for (const file of postFiles) {
    for (const m of file.code.matchAll(/(?<![\w$.])timestamp\s*:\s*/g)) {
      const s = m.index + m[0].length;
      const e = endOfValue(file.code, s);
      let expr = file.text.slice(s, e).trim();
      if (/^[\w$]+$/.test(expr)) {
        const fn = enclosing(file, m.index);
        const assign = new RegExp(`\\b${expr}\\s*=\\s*([^;\\n]+)`).exec(file.text.slice(fn[0], m.index));
        if (assign) expr = assign[1].trim();
      }
      const seconds = /\/\s*1000\b|\/\s*1e3\b|\.unix\s*\(\s*\)|time\.time\s*\(\s*\)/.test(expr) || (/^\d+$/.test(expr) && expr.length <= 10);
      if (!seconds) continue;
      const loc = file.loc(m.index);
      add('timestamp-seconds', 'timestamp', 'error', `The event timestamp is ${expr}, which is seconds since the epoch; Flagsmith expects milliseconds and rejects each such event.`, loc, changeFor(loc, [/timestamp/i], ['add']));
    }
  }

  // ---- payload size ----
  for (const t of tracks) {
    if (t.args.length < 2) continue;
    const [a] = t.args[1];
    const b = t.args[t.args.length - 1][1];
    const metaText = t.file.text.slice(a, b);
    let evidence = HEAVY.exec(metaText)?.[0] ?? null;
    let dims = null;
    let via = null;
    if (!evidence) {
      for (const m of t.file.code.slice(a, b).matchAll(/\b([\w$]+)\s*\(/g)) {
        for (const def of ctx.defs.get(m[1]) ?? []) {
          const body = def.file.text.slice(def.body[0], def.body[1]);
          const hit = HEAVY.exec(body);
          if (!hit) continue;
          evidence = hit[0];
          via = m[1];
          const w = /\.width\s*=\s*(\d+)/.exec(body);
          const h = /\.height\s*=\s*(\d+)/.exec(body);
          if (w && h) dims = [Number(w[1]), Number(h[1])];
          break;
        }
        if (evidence) break;
      }
    }
    const bigLiteral = t.file.strings.filter((s) => s.start >= a && s.end <= b).reduce((n, s) => n + s.value.length, 0);
    if (!evidence && bigLiteral < 64 * 1024) continue;
    const est = dims ? Math.ceil((dims[0] * dims[1] * 4 * 4) / 3) : bigLiteral >= 64 * 1024 ? bigLiteral : null;
    const loc = t.file.loc(t.pos);
    const source = via ? `${via}(), which uses ${evidence}` : evidence ?? 'a large string literal';
    const size = dims
      ? ` of a ${dims[0]} x ${dims[1]} canvas: up to about ${(est / 1048576).toFixed(2)} MiB (${dims[0]} x ${dims[1]} x 4 bytes, base64-encoded; real PNGs compress, noise does not)`
      : est
        ? `: ${(est / 1048576).toFixed(2)} MiB of literal text`
        : '; its size depends on the data at run time';
    add(
      'large-payload',
      'batch-size',
      est != null && est > BATCH_LIMIT ? 'error' : 'warning',
      `trackEvent(${t.file.text.slice(...t.args[0]).trim()}) attaches ${source}${size}. Flagsmith rejects a batch over 2 MiB whole (413), losing every event in it.`,
      loc,
      changeFor(loc, [/toDataURL|base64|value\s*:/], ['add']),
    );
  }

  // ---- the export itself ----
  const variations = spec.feature?.variations ?? [];
  const keys = new Set(variations.map((v) => v.key).filter((k) => k != null && k !== ''));
  for (const v of variations) {
    if (v.key != null && v.key !== '') continue;
    // The `"key": null` line of this variation (exports put it on the value's line or just above).
    const valueLine = specFile ? lineAfter(specFile.text, '"variations"', JSON.stringify(v.value)) : null;
    const specLines = specFile ? specFile.text.split(/\r?\n/) : [];
    const keyLine = [valueLine, valueLine - 1, valueLine + 1].find((l) => /"key"\s*:\s*(null|"")/.test(specLines[l - 1] ?? ''));
    const line = keyLine ?? valueLine;
    const loc = specFile ? { file: specFile.rel, line, text: specFile.text.split(/\r?\n/)[line - 1]?.trim() ?? '' } : null;
    add('unkeyed-variation', 'unkeyed-variation', 'error', `Variation with value ${JSON.stringify(v.value)} of ${feature} has no key. Flagsmith attributes exposures by key, so that arm is never counted. Recreate the variation with a key (mv-options) and export again.`, loc, changeFor(loc, [/"key"\s*:/]));
  }
  for (const k of Object.keys(spec.experiment?.rollout?.split ?? {})) {
    if (keys.has(k)) continue;
    const line = specFile ? lineOfText(specFile.text, '"split"') : null;
    const loc = specFile ? { file: specFile.rel, line, text: specFile.text.split(/\r?\n/)[line - 1]?.trim() ?? '' } : null;
    add('split-unknown-key', 'unkeyed-variation', 'error', `The split gives a share to ${k}, which is not the key of any variation (${[...keys].join(', ') || 'none have keys'}).`, loc, changeFor(loc, [/"split"/]));
  }

  // ---- traits the audience reads ----
  const audience = spec.experiment?.rollout?.audience;
  const segs = (audience?.segments ?? []).map((name) => (spec.segments ?? []).find((s) => s.name === name)).filter(Boolean);
  const needSets = segs.map((s) => ({ name: s.name, keys: segmentTraitKeys(s).filter((k) => !k.startsWith('$.')) })).filter((s) => s.keys.length);
  if (needSets.length) {
    const extra = new Set();
    for (const st of calls(['setTrait', 'setTraits']).filter(isSdk)) {
      if (!st.args.length) continue;
      if (st.method === 'setTrait') resolveStrings(ctx, st.file, ...st.args[0]).values.forEach((v) => extra.add(v.value));
      else traitKeys(ctx, st.file, ...st.args[0]).keys?.forEach((k) => extra.add(k));
    }
    const sites = [
      ...identifies.filter(isSdk).map((i) => ({ call: i, arg: i.args[1] })),
      ...calls(['getExperimentFlag']).filter((r) => r.file.node && r.args.length >= 2).map((r) => ({ call: r, arg: r.args[2] })),
      ...calls(['getIdentityFlags']).map((r) => ({ call: r, arg: r.args[1] })),
    ];
    const matchAll = audience?.match === 'all';
    for (const { call, arg } of sites) {
      const r = arg ? traitKeys(ctx, call.file, ...arg) : { keys: new Set(), partial: false, origin: null };
      if (!r.keys || r.partial) continue; // computed traits: lint cannot tell
      const have = new Set([...r.keys, ...(call.file.node ? [] : extra)]);
      const missingPer = needSets.map((s) => ({ seg: s, missing: s.keys.filter((k) => !have.has(k)) }));
      const ok = matchAll ? missingPer.every((m) => !m.missing.length) : missingPer.some((m) => !m.missing.length);
      if (ok) continue;
      const missing = [...new Set(missingPer.flatMap((m) => m.missing))];
      const near = missing.map((k) => closestEventName(k, [...have])).filter(Boolean);
      const loc = r.origin ?? call.file.loc(call.pos);
      const sentKeys = [...have];
      add(
        'trait-not-set',
        'outside-rollout',
        'error',
        `The audience segment ${needSets.map((s) => s.name).join(', ')} reads trait ${missing.join(', ')}; ${call.method}() on ${call.file.rel}:${call.file.lineOf(call.pos)} sets ${sentKeys.length ? sentKeys.join(', ') : 'no traits'}${near.length ? ` (did you mean ${missing[0]} instead of ${near[0]}?)` : ''}. Users identified here never match the audience, so they are never enrolled.`,
        loc,
        changeFor(loc, [...sentKeys, ...missing]),
      );
    }
  }

  findings.sort((x, y) => (x.level === y.level ? 0 : x.level === 'error' ? -1 : 1));
  return {
    findings,
    sent: Object.fromEntries([...sent].map(([k, v]) => [k, v.map((s) => `${s.file}:${s.line}`)])),
    unmatchedEvents: unmatched,
    dynamicEvents,
    files: files.map((f) => f.rel),
  };
}

const fileByRel = (files, rel) => files.find((f) => f.rel === rel);

function endOfValue(code, s) {
  let e = s;
  let d = 0;
  while (e < code.length) {
    const ch = code[e];
    if (OPEN[ch]) d++;
    else if (CLOSE[ch]) {
      if (d === 0) break;
      d--;
    } else if (d === 0 && (ch === ',' || ch === ';')) break;
    e++;
  }
  return e;
}

function lineOfText(text, needle) {
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

function lineAfter(text, anchor, needle) {
  const a = text.indexOf(anchor);
  const i = text.indexOf(needle, a < 0 ? 0 : a);
  return i < 0 ? lineOfText(text, anchor) : text.slice(0, i).split('\n').length;
}

function describeDiff(expected, got) {
  if (expected.toLowerCase() === got.toLowerCase()) return 'differs in case';
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm(expected) === norm(got)) return 'differs in case or separators';
  return 'differs in spelling';
}

// ---- running it ----------------------------------------------------------------------------

/** Lint an app on disk. Throws HeadcountError when it cannot run. */
export function lint({ cwd = '.', experiment = '.headcount/experiment.json', base, diffFile, src, exclude = [], sourceOnly = false } = {}) {
  const started = performance.now();
  cwd = resolve(cwd);
  const specPath = resolve(cwd, experiment);
  // No export yet (or --source-only): the rules that need only the code (src/lint-source.mjs).
  // A missing file at a path the user chose is still an error.
  const atDefault = relative(cwd, specPath).split(sep).join('/') === '.headcount/experiment.json';
  if (sourceOnly || (!existsSync(specPath) && atDefault)) return lintWithoutExport({ cwd, specPath, base, diffFile, src, exclude, started });
  if (!existsSync(specPath)) throw new HeadcountError(`No experiment file at ${specPath}.`, 'Run `headcount export` once and commit .headcount/experiment.json.');
  const specText = readFileSync(specPath, 'utf8');
  let spec;
  try {
    spec = JSON.parse(specText);
  } catch (err) {
    throw new HeadcountError(`${experiment} is not valid JSON (${err.message}).`, 'Re-run `headcount export` to regenerate it.');
  }
  validateSpec(spec, experiment);
  const files = collectFiles(cwd, { src: src?.length ? src : ['.'], exclude });
  if (!files.length) throw new HeadcountError(`No JavaScript or TypeScript source found under ${cwd}.`, 'Pass --src with the folders that hold your app code.');
  const diff = diffFile || base ? loadDiff({ diffFile, base, cwd }) : [];
  const rel = relative(cwd, specPath).split(sep).join('/');
  const result = lintSources({ spec, specFile: { rel, text: specText }, files, diff });
  const errors = result.findings.filter((f) => f.level === 'error').length;
  const warnings = result.findings.filter((f) => f.level === 'warning').length;
  return { ...result, cwd, experiment: rel, spec, errors, warnings, diffLines: diff.length, ms: performance.now() - started };
}

export function lintReport(r) {
  const out = [];
  const head = `${c.bold('headcount lint')}  ${r.errors ? c.red(`${r.errors} error${r.errors === 1 ? '' : 's'}`) : c.green('0 errors')}, ${r.warnings ? c.yellow(`${r.warnings} warning${r.warnings === 1 ? '' : 's'}`) : '0 warnings'}  ${c.grey(`${r.files.length} files, ${r.ms.toFixed(0)} ms`)}`;
  out.push(head, '');
  if (r.sourceOnly) out.push(c.yellow(`  ${SOURCE_ONLY_NOTE}`), '');
  for (const f of r.findings) {
    const lvl = f.level === 'error' ? c.red('ERROR  ') : c.yellow('WARNING');
    out.push(`  ${lvl} ${c.bold(f.title)}${f.location ? `  ${c.cyan(`${f.location.file}:${f.location.line}`)}` : ''}`);
    out.push(`          ${f.message}`);
    if (f.causeTitle) out.push(c.grey(`          Likely cause (Flagsmith troubleshooting list): ${f.causeTitle}.`));
    if (f.change) out.push(c.grey(`          In this change: ${f.change.file}:${f.change.line} (${f.change.kind === 'del' ? 'removed' : 'added'}) ${f.change.text}`));
    out.push('');
  }
  const sentNames = Object.keys(r.sent);
  out.push(c.grey(`  Events sent: ${sentNames.length ? sentNames.join(', ') : 'none found'}${r.dynamicEvents.length ? `; ${r.dynamicEvents.length} with a computed name` : ''}.`));
  if (r.unmatchedEvents.length) out.push(c.grey(`  Sent but no metric counts them: ${r.unmatchedEvents.join(', ')}.`));
  out.push(c.grey('  Lint reads the source only; it cannot see what Flagsmith counts. The full check (headcount run) is the verdict.'));
  return out.join('\n');
}

export function lintMarkdown(r) {
  const lines = [];
  const status = r.errors ? '❌' : r.warnings ? '⚠️' : '✅';
  lines.push(`## ${status} Headcount lint: ${r.errors} error${r.errors === 1 ? '' : 's'}, ${r.warnings} warning${r.warnings === 1 ? '' : 's'}`);
  lines.push('');
  lines.push(`A static first opinion from the source (${r.files.length} files, ${r.ms.toFixed(0)} ms). It cannot see what Flagsmith counts; the full check is the verdict.`);
  lines.push('');
  if (r.sourceOnly) lines.push(`> ${SOURCE_ONLY_NOTE}`, '');
  if (r.findings.length) {
    lines.push('| Level | Finding | Where | Detail |');
    lines.push('|---|---|---|---|');
    const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
    for (const f of r.findings) {
      const where = f.change ? `\`${f.change.file}:${f.change.line}\`` : f.location ? `\`${f.location.file}:${f.location.line}\`` : '';
      lines.push(`| ${f.level} | ${cell(f.title)} | ${where} | ${cell(f.message)}${f.causeTitle ? ` *Likely cause: ${cell(f.causeTitle)}.*` : ''} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** GitHub workflow commands, one per finding, at the changed line when the diff has one. */
export function lintAnnotations(r, { workspace = process.env.GITHUB_WORKSPACE } = {}) {
  return r.findings.map((f) => {
    const at = f.change ?? f.location;
    let file = at?.file;
    if (file && !f.change && workspace) file = relative(workspace, resolve(r.cwd, file)).split(sep).join('/');
    const props = [file ? `file=${escProp(file)}` : null, at?.line ? `line=${at.line}` : null, `title=${escProp(`Headcount lint: ${f.title}`)}`].filter(Boolean).join(',');
    return `::${f.level === 'error' ? 'error' : 'warning'} ${props}::${esc(f.message)}`;
  });
}

export function lintJson(r) {
  return {
    version: 1,
    ok: r.errors === 0,
    errors: r.errors,
    warnings: r.warnings,
    ms: Math.round(r.ms * 10) / 10,
    files: r.files.length,
    experiment: r.experiment,
    sourceOnly: Boolean(r.sourceOnly),
    findings: r.findings,
    sent: r.sent,
    unmatchedEvents: r.unmatchedEvents,
    dynamicEvents: r.dynamicEvents,
  };
}

export const LINT_HELP = `${c.bold('lint')}  Static pre-flight in seconds: no Docker, no Flagsmith. Reads the source and the
      experiment file for causes on Flagsmith's troubleshooting list. A first opinion; the
      full run is the verdict. Exit 0 no errors, 1 errors found, 2 could not run.
  --experiment <file>    default .headcount/experiment.json
  --cwd <dir>            the app's repository (default: current directory)
  --src <dirs>           comma-separated folders or files to read (default: everything)
  --exclude <paths>      comma-separated paths to skip (node_modules, tests, dist are skipped)
  --base <ref>           git ref to compare with: findings in the change get its line
  --diff-file <patch>    read the change from a patch file instead of git
  --summary <file>       append Markdown (the Action passes $GITHUB_STEP_SUMMARY)
  --annotate             print GitHub workflow-command annotations
  --json                 print the result as JSON (same as --format json)
  --format <f>           text (default), json, or sarif (SARIF 2.1.0 for GitHub code scanning)
  --sarif <file>         also write SARIF 2.1.0 to this file, whatever --format prints
  --source-only          skip the experiment file: only the rules that need just the code.
                         Lint does this by itself when .headcount/experiment.json is missing.`;

/** `headcount lint ...` */
export async function lintCommand(argv) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      experiment: { type: 'string' },
      cwd: { type: 'string' },
      src: { type: 'string' },
      exclude: { type: 'string' },
      base: { type: 'string' },
      'diff-file': { type: 'string' },
      summary: { type: 'string' },
      annotate: { type: 'boolean' },
      json: { type: 'boolean' },
      format: { type: 'string' },
      sarif: { type: 'string' },
      'source-only': { type: 'boolean' },
      'no-color': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values['no-color']) setColour(false);
  if (values.help) {
    console.log(LINT_HELP);
    return 0;
  }
  const format = values.format ?? (values.json ? 'json' : 'text');
  if (!['text', 'json', 'sarif'].includes(format)) {
    console.error(`${c.red('headcount lint:')} --format must be text, json or sarif (got "${format}").`);
    return 2;
  }
  const list = (s) => (s ? s.split(',').map((x) => x.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean) : []);
  try {
    const r = lint({
      cwd: values.cwd,
      experiment: values.experiment,
      base: values.base,
      diffFile: values['diff-file'] ? resolve(values['diff-file']) : undefined,
      src: list(values.src),
      exclude: list(values.exclude),
      sourceOnly: values['source-only'],
    });
    if (r.sourceOnly && format !== 'text') console.error(`headcount lint: ${SOURCE_ONLY_NOTE}`);
    const sarif = format === 'sarif' || values.sarif ? JSON.stringify((await import('./sarif.mjs')).lintSarif(r), null, 1) : null;
    if (values.sarif) writeFileSync(resolve(values.sarif), `${sarif}\n`);
    if (values.annotate) for (const a of lintAnnotations(r)) console.log(a);
    if (values.summary) {
      try {
        appendFileSync(values.summary, `${lintMarkdown(r)}\n`);
      } catch {
        // the summary is a convenience
      }
    }
    if (format === 'sarif') console.log(sarif);
    else if (format === 'json') console.log(JSON.stringify(lintJson(r), null, 1));
    else console.log(lintReport(r));
    return r.errors ? 1 : 0;
  } catch (err) {
    const known = err instanceof HeadcountError;
    console.error(`${c.red('headcount lint:')} ${known ? err.message : err?.stack ?? err}`);
    if (known && err.hint) console.error(`${c.grey('next:')} ${err.hint}`);
    if (values.summary) {
      try {
        appendFileSync(values.summary, `## ⚠️ Headcount lint could not run\n\n> ${String(err?.message ?? err).split('\n').join('\n> ')}\n\n`);
      } catch {
        // ignore
      }
    }
    return 2;
  }
}

// The lexer and call readers, shared with `headcount mutate` (src/mutate.mjs) so the two read
// the source the same way.
export const parser = { makeFile, buildContext, findCalls, resolveStrings, traitKeys, unwrap, enclosing, functionName, matchClose, splitTop, skipWs, endOfValue, READS, EXPOSURE };
