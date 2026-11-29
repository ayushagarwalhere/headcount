// `headcount watch`: drift alerts from Flagsmith's organisation webhook.
//
// `headcount export --check` only finds drift when someone runs it. `watch` is a small HTTP
// receiver for Flagsmith's organisation webhook instead: Flagsmith posts every audit-log entry
// (event type AUDIT_LOG_CREATED), signed with the webhook's secret. The receiver
//   1. verifies the X-Flagsmith-Signature header (hex HMAC-SHA256 of the raw body; constant-time
//      compare; unsigned and badly signed deliveries get 401),
//   2. keeps only entries about the experiment in the committed file: the experiment itself and
//      its rollout, its metrics, its audience segments, and its flag and variations,
//   3. waits for a burst of entries to settle (a few quick edits write several), then re-runs
//      the export for that experiment, and
//   4. when the file would change, prepares a pull request: by default only in a local folder
//      (the new file, a unified diff, a PR title and body). `--open-pr` pushes a branch and runs
//      `gh pr create`; that path has not been run against a real repository yet.
// That pull request then runs through Headcount itself like any other change to the file.
//
// The admin credential comes from the environment only (FLAGSMITH_ADMIN_TOKEN or
// FLAGSMITH_ADMIN_API_KEY) and so does the webhook secret (HEADCOUNT_WEBHOOK_SECRET). Nothing
// written to disk contains either; the writer refuses if it would.
//
// Zero dependencies: node:http and node:crypto.

import { createServer } from 'node:http';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, appendFileSync, copyFileSync } from 'node:fs';
import { join, resolve, relative, dirname, basename, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { Flagsmith } from './flagsmith.mjs';
import { buildSpec, findExperiment } from './export.mjs';
import { validateSpec } from './spec.mjs';
import { HeadcountError, c, setColour } from './ui.mjs';

export const SIGNATURE_HEADER = 'x-flagsmith-signature';
export const DEFAULT_PORT = 8330;
export const DEFAULT_PATH = '/flagsmith/webhook';
export const DEFAULT_OUT_DIR = '.headcount-watch';
export const MAX_BODY_BYTES = 1024 * 1024;

// ---- signature -------------------------------------------------------------------------------

/** Flagsmith's signature: hex HMAC-SHA256 of the raw request body (api/core/signing.py). */
export function signPayload(body, secret) {
  return createHmac('sha256', String(secret)).update(body).digest('hex');
}

/**
 * Check a delivery's signature against the raw body bytes. Never parses the body first: Flagsmith
 * signs the exact bytes it sends (`json.dumps(data, sort_keys=True)`), so re-serialising would
 * break the check. Returns { ok, reason }.
 */
export function verifySignature(rawBody, header, secret) {
  if (!secret) return { ok: false, reason: 'no webhook secret is configured' };
  const value = Array.isArray(header) ? header[0] : header;
  if (value == null || String(value).trim() === '') return { ok: false, reason: 'missing X-Flagsmith-Signature' };
  const given = String(value).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return { ok: false, reason: 'malformed X-Flagsmith-Signature' };
  const expected = Buffer.from(signPayload(rawBody, secret), 'hex');
  const got = Buffer.from(given, 'hex');
  return timingSafeEqual(expected, got) ? { ok: true, reason: 'signature verified' } : { ok: false, reason: 'signature does not match' };
}

// ---- which audit-log entries matter ----------------------------------------------------------

/**
 * What the receiver needs to know about the watched experiment to filter audit-log entries.
 * Ids come from the live instance; names from both the live instance and the committed file, so
 * a rename is still recognised.
 */
export async function loadContext(fs, { environment, experiment, spec }) {
  const env = await fs.get(`/environments/${environment}/`);
  const exp = await findExperiment(fs, environment, experiment);
  const audience = exp.experiment_rollout?.audience?.segments ?? [];
  return {
    envKey: environment,
    projectId: env.project,
    experimentId: exp.id,
    experimentNames: new Set([exp.name, spec?.experiment?.name].filter(Boolean)),
    featureId: exp.feature?.id ?? null,
    featureNames: new Set([exp.feature?.name, spec?.feature?.name].filter(Boolean)),
    metricIds: new Set((exp.metrics ?? []).map((m) => m.metric).filter((x) => x != null)),
    metricNames: new Set((spec?.metrics ?? []).map((m) => m.name).filter(Boolean)),
    segmentIds: new Set(audience.map((s) => s.id).filter((x) => x != null)),
    segmentNames: new Set([...(spec?.segments ?? []).map((s) => s.name), ...audience.map((s) => s.name)].filter(Boolean)),
  };
}

/** Add the names from a freshly exported spec, so later entries about them still match. */
export function rememberNames(ctx, spec) {
  if (!spec) return ctx;
  if (spec.experiment?.name) ctx.experimentNames.add(spec.experiment.name);
  if (spec.feature?.name) ctx.featureNames.add(spec.feature.name);
  for (const m of spec.metrics ?? []) if (m.name) ctx.metricNames.add(m.name);
  for (const s of spec.segments ?? []) if (s.name) ctx.segmentNames.add(s.name);
  return ctx;
}

function authorLabel(author) {
  if (!author) return 'an API key';
  if (typeof author !== 'object') return String(author);
  const name = [author.first_name, author.last_name].filter(Boolean).join(' ');
  return author.email ? (name ? `${name} (${author.email})` : author.email) : name || `user ${author.id ?? '?'}`;
}

const EXPERIMENT_LOG = /^Experiment '(.*)' (rollout set to|created|updated|running|paused|completed|deleted)\b/;
const METRIC_LOG = /^Metric '(.*)' (created|updated|deleted)$/;
const SEGMENT_LOG = /^(?:New Segment created|Segment updated|Segment deleted): (.*)$/;
const FEATURE_LOG = /^(?:New Flag \/ Remote Config created|Flag \/ Remote Config updated|Flag \/ Remote Config Deleted): (.*)$/;

/**
 * Decide whether one webhook delivery is about the watched experiment.
 * Returns { relevant, kind, reason, id, type, objectId, log, author }; kind is one of
 * experiment | rollout | metric | segment | variation | flag when relevant.
 */
export function classifyEvent(payload, ctx) {
  if (!payload || typeof payload !== 'object') return { relevant: false, reason: 'the body is not a JSON object' };
  if (payload.event_type !== 'AUDIT_LOG_CREATED') {
    return { relevant: false, reason: `event type ${payload.event_type ?? '(missing)'} is not AUDIT_LOG_CREATED` };
  }
  const d = payload.data && typeof payload.data === 'object' ? payload.data : {};
  const info = {
    id: d.id ?? null,
    type: d.related_object_type ?? null,
    objectId: d.related_object_id ?? null,
    log: String(d.log ?? ''),
    author: authorLabel(d.author),
  };
  const no = (reason) => ({ ...info, relevant: false, reason });
  const yes = (kind) => ({ ...info, relevant: true, kind, reason: `${kind} change on the watched experiment` });

  const envKey = d.environment && typeof d.environment === 'object' ? d.environment.api_key : null;
  if (envKey && ctx.envKey && envKey !== ctx.envKey) return no('another environment');
  const projectId = d.project && typeof d.project === 'object' ? d.project.id : d.project;
  if (projectId != null && ctx.projectId != null && Number(projectId) !== Number(ctx.projectId)) return no('another project');

  const sameId = (set, id) => id != null && [...set].some((x) => Number(x) === Number(id));
  const log = info.log;
  switch (info.type) {
    case 'EXPERIMENT': {
      const m = EXPERIMENT_LOG.exec(log);
      const mine = (ctx.experimentId != null && Number(info.objectId) === Number(ctx.experimentId)) || (m && ctx.experimentNames.has(m[1]));
      if (!mine) return no('another experiment');
      return yes(m?.[2] === 'rollout set to' ? 'rollout' : 'experiment');
    }
    case 'METRIC': {
      const m = METRIC_LOG.exec(log);
      return sameId(ctx.metricIds, info.objectId) || (m && ctx.metricNames.has(m[1])) ? yes('metric') : no('a metric the experiment does not use');
    }
    case 'SEGMENT': {
      const m = SEGMENT_LOG.exec(log);
      return sameId(ctx.segmentIds, info.objectId) || (m && ctx.segmentNames.has(m[1])) ? yes('segment') : no('a segment outside the experiment audience');
    }
    case 'FEATURE': {
      const m = FEATURE_LOG.exec(log);
      const mine = (ctx.featureId != null && Number(info.objectId) === Number(ctx.featureId)) || (m && ctx.featureNames.has(m[1]));
      return mine ? yes('variation') : no('another flag');
    }
    case 'FEATURE_STATE': {
      const mine = [...ctx.featureNames].some((n) => log.includes(`feature '${n}'`) || log.includes(`feature: ${n}`));
      return mine ? yes('flag') : no('another flag');
    }
    default:
      return no(`${info.type ?? 'untyped'} entries are not part of the experiment file`);
  }
}

// ---- debounce ----------------------------------------------------------------------------------

/**
 * Collect items and hand them to `run` in one batch once no new item has arrived for `waitMs`
 * (and at the latest `maxWaitMs` after the first item of a batch). Batches never overlap: items
 * that arrive during a run form the next batch.
 */
export class Debouncer {
  constructor({ waitMs = 3000, maxWaitMs = 30_000, run, onError = () => {} }) {
    this.waitMs = waitMs;
    this.maxWaitMs = Math.max(maxWaitMs, waitMs);
    this.run = run;
    this.onError = onError;
    this.pending = [];
    this.timer = null;
    this.firstAt = 0;
    this.running = false;
    this.batches = 0;
    this.closed = false;
  }

  push(item) {
    if (this.closed) return;
    this.pending.push(item);
    const now = Date.now();
    if (!this.firstAt) this.firstAt = now;
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.max(0, Math.min(this.waitMs, this.firstAt + this.maxWaitMs - now));
    this.timer = setTimeout(() => this.fire(), delay);
  }

  async fire() {
    this.timer = null;
    if (this.running || this.closed) return; // the running batch picks the rest up when it ends
    const batch = this.pending;
    this.pending = [];
    this.firstAt = 0;
    if (!batch.length) return;
    this.running = true;
    this.batches += 1;
    try {
      await this.run(batch);
    } catch (err) {
      this.onError(err);
    } finally {
      this.running = false;
    }
    if (this.pending.length && !this.timer) {
      this.firstAt = Date.now();
      this.timer = setTimeout(() => this.fire(), this.waitMs);
    }
  }

  /** Resolves when nothing is waiting or running. */
  async idle() {
    while (this.timer || this.running || this.pending.length) await new Promise((r) => setTimeout(r, 10));
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

// ---- unified diff ------------------------------------------------------------------------------

function splitLines(text) {
  if (text === '') return { lines: [], eol: true };
  const eol = text.endsWith('\n');
  const lines = text.split('\n');
  if (eol) lines.pop();
  return { lines, eol };
}

function editScript(a, b, aKeys, bKeys) {
  const n = a.length;
  const m = b.length;
  const ops = [];
  if ((n + 1) * (m + 1) > 4_000_000) {
    // Too large for the table; a whole-file replacement is still a correct patch.
    for (const line of a) ops.push({ op: '-', text: line });
    for (const line of b) ops.push({ op: '+', text: line });
    return ops;
  }
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * w + j] = aKeys[i] === bKeys[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aKeys[i] === bKeys[j]) {
      ops.push({ op: ' ', text: a[i], ai: i, bi: j });
      i++;
      j++;
    } else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) {
      ops.push({ op: '-', text: a[i], ai: i });
      i++;
    } else {
      ops.push({ op: '+', text: b[j], bi: j });
      j++;
    }
  }
  while (i < n) ops.push({ op: '-', text: a[i], ai: i++ });
  while (j < m) ops.push({ op: '+', text: b[j], bi: j++ });
  return ops;
}

/**
 * A unified diff (the format `git apply` and `patch -p1` read) from oldText to newText for one
 * file, with `context` lines around each change. Empty string when the texts are equal.
 */
export function unifiedDiff(oldText, newText, { path = 'file', context = 3 } = {}) {
  if (oldText === newText) return '';
  const A = splitLines(oldText);
  const B = splitLines(newText);
  // A last line without a newline differs from the same text with one.
  const keys = (x) => x.lines.map((l, i) => (i === x.lines.length - 1 && !x.eol ? `${l}\u0000` : l));
  const ops = editScript(A.lines, B.lines, keys(A), keys(B));
  // Running line counts before each op.
  let ai = 0;
  let bi = 0;
  for (const o of ops) {
    o.aBefore = ai;
    o.bBefore = bi;
    if (o.op !== '+') ai++;
    if (o.op !== '-') bi++;
    o.aNoEol = o.op !== '+' && !A.eol && ai === A.lines.length;
    o.bNoEol = o.op !== '-' && !B.eol && bi === B.lines.length;
  }
  const changed = ops.map((o, k) => (o.op === ' ' ? -1 : k)).filter((k) => k >= 0);
  const hunks = [];
  for (const k of changed) {
    const last = hunks.at(-1);
    if (last && k - last.lastChange <= 2 * context) last.lastChange = k;
    else hunks.push({ firstChange: k, lastChange: k });
  }
  const range = (start, count) => (count === 1 ? `${start}` : `${count === 0 ? start : start},${count}`);
  let out = `--- a/${path}\n+++ b/${path}\n`;
  for (const h of hunks) {
    const from = Math.max(0, h.firstChange - context);
    const to = Math.min(ops.length, h.lastChange + 1 + context);
    const slice = ops.slice(from, to);
    const aCount = slice.filter((o) => o.op !== '+').length;
    const bCount = slice.filter((o) => o.op !== '-').length;
    const aStart = ops[from].aBefore + (aCount ? 1 : 0);
    const bStart = ops[from].bBefore + (bCount ? 1 : 0);
    out += `@@ -${aCount === 0 ? `${aStart},0` : range(aStart, aCount)} +${bCount === 0 ? `${bStart},0` : range(bStart, bCount)} @@\n`;
    for (const o of slice) {
      out += `${o.op}${o.text}\n`;
      if ((o.op === '-' && o.aNoEol) || (o.op === '+' && o.bNoEol) || (o.op === ' ' && (o.aNoEol || o.bNoEol))) {
        out += '\\ No newline at end of file\n';
      }
    }
  }
  return out;
}

// ---- the proposal ------------------------------------------------------------------------------

/** Structured differences between two specs: [{ path, from, to }] (same walk as diffSpecs). */
export function specChanges(committed, live, path = '') {
  const isObj = (x) => x && typeof x === 'object';
  if (isObj(committed) && isObj(live)) {
    const keys = new Set([...Object.keys(committed), ...Object.keys(live)]);
    return [...keys].flatMap((k) => specChanges(committed[k], live[k], path ? `${path}.${k}` : k));
  }
  return JSON.stringify(committed) === JSON.stringify(live) ? [] : [{ path, from: committed, to: live }];
}

/** "experiment.rollout.rollout_percentage" -> "rollout_percentage", "metrics.0.event" -> "metrics[0].event". */
export function changeLabel(path) {
  return path
    .replace(/^experiment\.rollout\./, '')
    .replace(/^experiment\./, '')
    .replace(/\.(\d+)(?=\.|$)/g, '[$1]');
}

const shown = (v) => (v === undefined ? '(none)' : JSON.stringify(v));

function changePhrase(ch) {
  const from = shown(ch.from);
  const to = shown(ch.to);
  return from.length + to.length <= 48 ? `${changeLabel(ch.path)} ${from} -> ${to}` : `${changeLabel(ch.path)} changed`;
}

export function prTitle(changes, experimentName) {
  if (!changes.length) return `Flagsmith: no change on ${experimentName}`;
  const more = changes.length > 1 ? ` (+${changes.length - 1} more)` : '';
  return `Flagsmith: ${changePhrase(changes[0])}${more} on ${experimentName}`;
}

const cell = (v) => {
  const s = shown(v);
  const clipped = s.length > 120 ? `${s.slice(0, 117)}...` : s;
  return `\`${clipped.replace(/\|/g, '\\|').replace(/`/g, "'")}\``;
};

export function prBody({ changes, events, relPath, experimentName }) {
  const lines = [
    `Flagsmith's live experiment "${experimentName}" no longer matches \`${relPath}\`. This pull request updates the committed file to what Flagsmith serves now, so Headcount tests the experiment that is actually live.`,
    '',
    '### What changed in Flagsmith',
    '',
    '| Field | Committed | Live |',
    '|---|---|---|',
    ...changes.map((ch) => `| \`${changeLabel(ch.path)}\` | ${cell(ch.from)} | ${cell(ch.to)} |`),
    '',
    '### Audit-log entries behind it',
    '',
    ...(events.length
      ? events.map((e) => `- audit #${e.id ?? '?'} (${e.type ?? 'unknown'}): ${e.log || '(no log text)'}, by ${e.author ?? 'unknown'}`)
      : ['- none recorded (prepared from a manual check)']),
    '',
    '### What happens next',
    '',
    'Headcount runs on this pull request like on any other change to the experiment file: it boots a throwaway Flagsmith, recreates the experiment from the new file and checks that every arm is still counted. Merge it if the change in Flagsmith was intended. If it was not, undo it in Flagsmith and close this pull request.',
    '',
    `Prepared by \`headcount watch\` from Flagsmith's organisation webhook. The file holds no keys.`,
    '',
  ];
  return lines.join('\n');
}

// ---- keep the committed file's formatting ------------------------------------------------------

/** Parse JSON text into a tree of source spans: { start, end, kind, keys?: Map, items?: [] }. */
export function jsonSpans(text) {
  let i = 0;
  const ws = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const fail = () => {
    throw new SyntaxError(`unexpected ${JSON.stringify(text[i] ?? 'end')} at ${i}`);
  };
  const str = () => {
    const start = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (text[i] !== '"') fail();
    i++;
    return { start, end: i, kind: 'scalar', value: JSON.parse(text.slice(start, i)) };
  };
  const value = () => {
    ws();
    const start = i;
    if (text[i] === '{') {
      i++;
      const keys = new Map();
      ws();
      if (text[i] === '}') return { start, end: ++i, kind: 'object', keys };
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        const k = str().value;
        ws();
        if (text[i++] !== ':') fail();
        keys.set(k, value());
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === '}') return { start, end: ++i, kind: 'object', keys };
        else fail();
      }
    }
    if (text[i] === '[') {
      i++;
      const items = [];
      ws();
      if (text[i] === ']') return { start, end: ++i, kind: 'array', items };
      for (;;) {
        items.push(value());
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === ']') return { start, end: ++i, kind: 'array', items };
        else fail();
      }
    }
    if (text[i] === '"') return str();
    const m = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64));
    if (!m) fail();
    i += m[0].length;
    return { start, end: i, kind: 'scalar', value: JSON.parse(m[0]) };
  };
  const root = value();
  ws();
  if (i !== text.length) fail();
  return root;
}

/** One-line JSON in the committed file's inline style: { "a": 1, "b": [2, 3] }. */
function inlineJson(v) {
  if (Array.isArray(v)) return v.length ? `[${v.map(inlineJson).join(', ')}]` : '[]';
  if (v && typeof v === 'object') {
    const entries = Object.entries(v);
    return entries.length ? `{ ${entries.map(([k, x]) => `${JSON.stringify(k)}: ${inlineJson(x)}`).join(', ')} }` : '{}';
  }
  return JSON.stringify(v);
}

/**
 * The live spec written over the committed text, changing only the values that differ, so a
 * hand-formatted file gets a one-line diff for a one-value change. Falls back to the export's
 * own formatting when the text cannot be edited in place (or the result would not parse back to
 * the live spec).
 */
export function editJsonText(text, oldValue, newValue) {
  const standard = `${JSON.stringify(newValue, null, 2)}\n`;
  let root;
  try {
    root = jsonSpans(text);
  } catch {
    return standard;
  }
  const edits = [];
  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  // Key order does not matter: the edit keeps the committed file's order.
  const canon = (x) =>
    Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x;
  const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  const walk = (node, a, b) => {
    if (same(a, b)) return;
    if (node.kind === 'object' && isObj(a) && isObj(b) && same(Object.keys(a).sort(), Object.keys(b).sort())) {
      for (const k of Object.keys(b)) walk(node.keys.get(k), a[k], b[k]);
      return;
    }
    if (node.kind === 'array' && Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      b.forEach((x, k) => walk(node.items[k], a[k], x));
      return;
    }
    const original = text.slice(node.start, node.end);
    let replacement;
    if (node.kind === 'scalar') replacement = JSON.stringify(b);
    else if (!original.includes('\n')) replacement = inlineJson(b);
    else {
      const lineStart = text.lastIndexOf('\n', node.start) + 1;
      const indent = /^\s*/.exec(text.slice(lineStart, node.start))[0];
      replacement = JSON.stringify(b, null, 2).split('\n').join(`\n${indent}`);
    }
    edits.push({ start: node.start, end: node.end, replacement });
  };
  walk(root, oldValue, newValue);
  let out = text;
  for (const e of edits.sort((x, y) => y.start - x.start)) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  try {
    if (same(JSON.parse(out), newValue)) return out.endsWith('\n') ? out : `${out}\n`;
  } catch {
    // fall through
  }
  return standard;
}

/**
 * Everything a pull request needs, or null when the live experiment matches the committed file.
 *   committedText: the file as it is on disk; committed: it parsed; live: buildSpec()'s result
 */
export function buildProposal({ committedText, committed, live, events = [], relPath = '.headcount/experiment.json' }) {
  const changes = specChanges(committed, live);
  if (!changes.length) return null;
  const newText = editJsonText(committedText, committed, live);
  const sha = createHash('sha256').update(newText).digest('hex').slice(0, 12);
  const experimentName = live.experiment?.name ?? committed.experiment?.name ?? 'the experiment';
  return {
    sha,
    branch: `headcount/flagsmith-drift-${sha}`,
    file: relPath,
    title: prTitle(changes, experimentName),
    body: prBody({ changes, events, relPath, experimentName }),
    diff: unifiedDiff(committedText, newText, { path: relPath }),
    newText,
    changes,
    events: events.map((e) => ({ id: e.id ?? null, type: e.type ?? null, kind: e.kind ?? null, log: e.log ?? '' })),
  };
}

/** Throws when any text contains one of the secrets (admin credential, webhook secret). */
export function assertNoSecrets(texts, secrets) {
  for (const s of secrets.filter((x) => typeof x === 'string' && x.length >= 4)) {
    for (const [name, text] of Object.entries(texts)) {
      if (String(text).includes(s)) throw new HeadcountError(`Refusing to write ${name}: it would contain a credential.`);
    }
  }
}

/**
 * Write the proposal into <outDir>/<branch as a folder name>/. Idempotent: the folder name is the
 * hash of the new file, so the same live state is written once. Returns { status, dir }:
 * 'written' or 'unchanged'.
 */
export function writeProposal(proposal, outDir, { secrets = [] } = {}) {
  const dir = join(outDir, proposal.branch.replace(/\//g, '--'));
  const meta = {
    branch: proposal.branch,
    sha: proposal.sha,
    file: proposal.file,
    title: proposal.title,
    changes: proposal.changes.map((ch) => ({ path: ch.path, from: ch.from ?? null, to: ch.to ?? null })),
    events: proposal.events,
  };
  const files = {
    [proposal.file]: proposal.newText,
    'change.diff': proposal.diff,
    'pr-title.txt': `${proposal.title}\n`,
    'pr-body.md': proposal.body,
    'proposal.json': `${JSON.stringify(meta, null, 2)}\n`,
  };
  assertNoSecrets(files, secrets);
  const metaFile = join(dir, 'proposal.json');
  if (existsSync(metaFile)) {
    try {
      if (JSON.parse(readFileSync(metaFile, 'utf8')).sha === proposal.sha) return { status: 'unchanged', dir };
    } catch {
      // unreadable: write it again
    }
  }
  for (const [name, text] of Object.entries(files)) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return { status: 'written', dir };
}

// ---- --open-pr (not run against a real repository yet) ----------------------------------------

function execCommand(cmd, args, { cwd } = {}) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', (err) => done({ code: 127, output: String(err) }));
    child.on('close', (code) => done({ code, output }));
  });
}

/**
 * Push the proposal as a branch and open a pull request with the GitHub CLI. Works in a separate
 * git worktree, so the watcher never touches the checkout it runs from. Skips when an open pull
 * request for the same branch (same file content) already exists.
 *
 * UNVERIFIED: written for `gh` 2.x and git 2.x but never executed against a real repository.
 */
export async function openPullRequest({ repoRoot, proposal, proposalDir, base = 'main', exec = execCommand, log = () => {} }) {
  const must = async (cmd, args, opts) => {
    const r = await exec(cmd, args, opts);
    if (r.code !== 0) throw new HeadcountError(`${cmd} ${args[0] === '-C' ? args[2] : args[0]} failed (exit ${r.code}): ${String(r.output).trim().split('\n').slice(-2).join(' ')}`);
    return r;
  };
  const existing = await exec('gh', ['pr', 'list', '--head', proposal.branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url'], { cwd: repoRoot });
  if (existing.code === 0 && String(existing.output).trim()) return { status: 'exists', url: String(existing.output).trim() };
  await must('git', ['-C', repoRoot, 'fetch', 'origin', base]);
  // A fresh empty folder each time: a fixed name per proposal collides with one left by an
  // interrupted run, and `git worktree add` refuses a path that already has files in it.
  const worktree = mkdtempSync(join(tmpdir(), `headcount-pr-${proposal.sha}-`));
  try {
    await must('git', ['-C', repoRoot, 'worktree', 'add', '-B', proposal.branch, worktree, `origin/${base}`]);
    const target = join(worktree, proposal.file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(proposalDir, proposal.file), target);
    await must('git', ['-C', worktree, 'add', '--', proposal.file]);
    await must('git', ['-C', worktree, 'commit', '-m', proposal.title, '-m', "Prepared by headcount watch from Flagsmith's organisation webhook."]);
    await must('git', ['-C', worktree, 'push', '-u', 'origin', proposal.branch]);
    const created = await must('gh', ['pr', 'create', '--base', base, '--head', proposal.branch, '--title', proposal.title, '--body-file', join(proposalDir, 'pr-body.md')], { cwd: worktree });
    const url = String(created.output).trim().split('\n').at(-1);
    log(`opened ${url}`);
    return { status: 'opened', url };
  } finally {
    await exec('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktree]);
    rmSync(worktree, { recursive: true, force: true });
  }
}

// ---- the receiver ------------------------------------------------------------------------------

/**
 * The HTTP server. POST <path> with a signed body; GET /healthz for a liveness probe.
 * 401 unsigned or badly signed, 400 not JSON, 413 too large, 202 relevant, 200 verified but
 * ignored (so Flagsmith does not retry it), 200 duplicate delivery of an audit entry already seen.
 */
export function createReceiver({ secret, path = DEFAULT_PATH, classify, onRelevant, onDelivery, maxBody = MAX_BODY_BYTES, seen = new Set() }) {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://receiver.invalid');
    const send = (code, obj) => {
      if (res.headersSent) return;
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(`${JSON.stringify(obj)}\n`);
    };
    if (req.method === 'GET' && url.pathname === '/healthz') return send(200, { ok: true });
    if (url.pathname !== path) return send(404, { error: 'not found' });
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return send(405, { error: 'POST only' });
    }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBody) tooBig = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) return send(413, { error: `body over ${maxBody} bytes` });
      const raw = Buffer.concat(chunks);
      const signature = req.headers[SIGNATURE_HEADER];
      const check = verifySignature(raw, signature, secret);
      const delivery = { signature: signature ?? null, verified: check.ok, reason: check.reason, body: raw.toString('utf8') };
      if (!check.ok) {
        onDelivery?.({ ...delivery, status: 401 });
        return send(401, { error: check.reason });
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        onDelivery?.({ ...delivery, status: 400 });
        return send(400, { error: 'the body is not JSON' });
      }
      const verdict = classify(payload);
      const key = payload?.event_type === 'AUDIT_LOG_CREATED' && verdict.id != null ? `audit:${verdict.id}` : null;
      if (key && seen.has(key)) {
        onDelivery?.({ ...delivery, status: 200, verdict: { ...verdict, relevant: false, reason: 'duplicate delivery' } });
        return send(200, { accepted: false, reason: 'duplicate delivery' });
      }
      if (key) {
        seen.add(key);
        if (seen.size > 5000) seen.delete(seen.values().next().value);
      }
      const status = verdict.relevant ? 202 : 200;
      send(status, { accepted: verdict.relevant, reason: verdict.reason });
      onDelivery?.({ ...delivery, status, verdict });
      if (verdict.relevant) onRelevant?.(verdict);
    });
  });
}

// ---- the watcher ------------------------------------------------------------------------------

/**
 * Start the receiver and the export loop. Resolves once listening, with
 *   { url, close(), proposals: Promise of the first written proposal (for --once), debouncer }.
 */
export async function startWatch(opts) {
  const {
    api, auth, environment, experiment, file, repoRoot, outDir, secret,
    port = DEFAULT_PORT, host = '127.0.0.1', path = DEFAULT_PATH,
    debounceMs = 3000, maxWaitMs = 30_000, openPr = false, base = 'main',
    record, log = () => {}, exec,
  } = opts;
  if (!secret) throw new HeadcountError('watch needs the webhook secret.', 'Set HEADCOUNT_WEBHOOK_SECRET to the secret you gave the organisation webhook in Flagsmith. Unsigned deliveries are always refused.');
  if (!auth?.token && !auth?.apiKey) throw new HeadcountError('watch needs an admin credential.', 'Set FLAGSMITH_ADMIN_API_KEY (an organisation API key) or FLAGSMITH_ADMIN_TOKEN in the environment. It is never written to disk.');
  if (!api || !environment) throw new HeadcountError('watch needs --api and --environment.', 'Example: headcount watch --api https://api.flagsmith.com --environment <env key>');
  if (!existsSync(file)) throw new HeadcountError(`Nothing to watch: ${file} does not exist.`, 'Run headcount export first and commit the file.');

  const committed = validateSpec(JSON.parse(readFileSync(file, 'utf8')), file);
  const fs = new Flagsmith(api, auth);
  const ctx = await loadContext(fs, { environment, experiment: experiment ?? committed.experiment.name, spec: committed });
  let rel = relative(repoRoot, file).split(sep).join('/');
  if (!rel || rel.startsWith('..')) rel = basename(file);
  const secrets = [auth.token, auth.apiKey, secret];

  let firstProposal;
  const proposals = new Promise((r) => (firstProposal = r));
  const reexport = async (events) => {
    const committedText = readFileSync(file, 'utf8');
    const current = JSON.parse(committedText);
    log('export', `re-exporting experiment ${ctx.experimentId} after ${events.length} audit entr${events.length === 1 ? 'y' : 'ies'}`);
    const live = await buildSpec({ api, auth, environment, experiment: ctx.experimentId });
    rememberNames(ctx, live);
    const proposal = buildProposal({ committedText, committed: current, live, events, relPath: rel });
    if (!proposal) {
      log('same', `no drift: the live experiment matches ${rel}`);
      return;
    }
    const written = writeProposal(proposal, outDir, { secrets });
    log(written.status === 'written' ? 'drift' : 'same', `${written.status === 'written' ? 'prepared' : 'already prepared'}: ${proposal.title} -> ${written.dir}`);
    let pr = null;
    if (openPr && written.status === 'written') {
      try {
        pr = await openPullRequest({ repoRoot, proposal, proposalDir: written.dir, base, exec, log: (m) => log('pr', m) });
      } catch (err) {
        pr = { status: 'failed', error: err.message };
        log('error', `--open-pr: ${err.message}; the proposal is still in ${written.dir}`);
      }
    }
    firstProposal({ proposal, ...written, pr });
  };
  const debouncer = new Debouncer({ waitMs: debounceMs, maxWaitMs, run: reexport, onError: (err) => log('error', `export failed: ${err.message}`) });
  const server = createReceiver({
    secret,
    path,
    classify: (payload) => classifyEvent(payload, ctx),
    onRelevant: (verdict) => debouncer.push(verdict),
    onDelivery: (d) => {
      if (record) appendFileSync(record, `${JSON.stringify({ signature: d.signature, verified: d.verified, status: d.status, body: d.body })}\n`);
      if (!d.verified) log('reject', `${d.status}: ${d.reason}`);
      else if (d.verdict) log(d.verdict.relevant ? 'event' : 'skip', `audit #${d.verdict.id ?? '?'} ${d.verdict.type ?? ''} "${d.verdict.log ?? ''}" -> ${d.verdict.reason}`);
    },
  });
  await new Promise((ok, fail) => {
    server.once('error', (err) => fail(new HeadcountError(`watch could not listen on ${host}:${port}: ${err.message}`, 'Pass --port to use another port.')));
    server.listen(port, host, ok);
  });
  const address = server.address();
  return {
    url: `http://${host}:${address.port}${path}`,
    port: address.port,
    context: ctx,
    debouncer,
    proposals,
    close: () =>
      new Promise((done) => {
        debouncer.close();
        server.close(() => done());
        server.closeAllConnections?.();
      }),
  };
}

// ---- CLI ---------------------------------------------------------------------------------------

const HELP = `${c.bold('headcount watch')}  Drift alerts from Flagsmith's organisation webhook.

Listens for Flagsmith's signed AUDIT_LOG_CREATED deliveries, keeps the ones about the experiment
in the committed file, re-exports it after a burst settles and, when the file would change,
prepares a pull request in a local folder (the new file, change.diff, pr-title.txt, pr-body.md).

  --api <url>            Flagsmith API base (or FLAGSMITH_API)
  --environment <key>    environment key (or FLAGSMITH_ENVIRONMENT)
  --experiment <name|id> default: the name in the committed file
  --file <path>          committed experiment file (default .headcount/experiment.json)
  --cwd <dir>            the app's repository (default: current directory)
  --port <n>             receiver port (default ${DEFAULT_PORT})
  --host <addr>          address to bind (default 127.0.0.1)
  --path <path>          webhook path (default ${DEFAULT_PATH})
  --out-dir <dir>        where proposals go (default ${DEFAULT_OUT_DIR}; keep it out of git)
  --debounce <ms>        quiet time before re-exporting (default 3000)
  --max-wait <ms>        re-export at the latest this long after the first entry (default 30000)
  --once                 stop after the first proposal is prepared
  --record <file>        append every delivery (signature, raw body) as JSON lines, for fixtures
  --open-pr              also push a branch and run \`gh pr create\` (not yet run on a real repo)
  --base <branch>        base branch for --open-pr (default main)

Environment only, never flags or files:
  HEADCOUNT_WEBHOOK_SECRET                       the organisation webhook's secret
  FLAGSMITH_ADMIN_API_KEY or FLAGSMITH_ADMIN_TOKEN  admin credential for the re-export

Register the webhook in Flagsmith (Organisation settings > Webhooks, or
POST /api/v1/organisations/<id>/webhooks/ {"url", "secret", "enabled": true}). Flagsmith refuses
private network addresses, so a real deployment needs a public URL or a tunnel to this port.
`;

export async function watchCli(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      api: { type: 'string' },
      environment: { type: 'string' },
      experiment: { type: 'string' },
      file: { type: 'string' },
      cwd: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      path: { type: 'string' },
      'out-dir': { type: 'string' },
      debounce: { type: 'string' },
      'max-wait': { type: 'string' },
      once: { type: 'boolean' },
      record: { type: 'string' },
      'open-pr': { type: 'boolean' },
      base: { type: 'string' },
      'no-color': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values['no-color']) setColour(false);
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const repoRoot = resolve(values.cwd ?? '.');
  const tag = { event: c.cyan, export: c.grey, same: c.green, drift: c.yellow, pr: c.blue, reject: c.red, error: c.red, skip: c.grey, info: c.grey };
  const log = (kind, msg) => console.log(`${(tag[kind] ?? String)(`[${kind}]`)} ${msg}`);
  try {
    const w = await startWatch({
      api: values.api ?? env.FLAGSMITH_API,
      auth: env.FLAGSMITH_ADMIN_TOKEN ? { token: env.FLAGSMITH_ADMIN_TOKEN } : env.FLAGSMITH_ADMIN_API_KEY ? { apiKey: env.FLAGSMITH_ADMIN_API_KEY } : {},
      environment: values.environment ?? env.FLAGSMITH_ENVIRONMENT,
      experiment: values.experiment,
      file: resolve(repoRoot, values.file ?? '.headcount/experiment.json'),
      repoRoot,
      outDir: resolve(repoRoot, values['out-dir'] ?? DEFAULT_OUT_DIR),
      secret: env.HEADCOUNT_WEBHOOK_SECRET,
      port: Number(values.port ?? DEFAULT_PORT),
      host: values.host ?? '127.0.0.1',
      path: values.path ?? DEFAULT_PATH,
      debounceMs: values.debounce ? Number(values.debounce) : undefined,
      maxWaitMs: values['max-wait'] ? Number(values['max-wait']) : undefined,
      openPr: values['open-pr'],
      base: values.base,
      record: values.record ? resolve(values.record) : undefined,
      log,
    });
    if (env.HEADCOUNT_WEBHOOK_SECRET.length < 16) log('info', 'the webhook secret is short; use 32 random characters or more');
    const ctx = w.context;
    log('info', `watching experiment ${ctx.experimentId} ("${[...ctx.experimentNames][0]}") on ${w.url}`);
    if (values.once) {
      const first = await w.proposals;
      await w.close();
      return first.pr && first.pr.status === 'failed' ? 1 : 0;
    }
    await new Promise((done) => {
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
    });
    await w.close();
    return 0;
  } catch (err) {
    if (err instanceof HeadcountError) {
      console.error(`\n${c.red('headcount:')} ${err.message}`);
      if (err.hint) console.error(`${c.grey('next:')} ${err.hint}`);
    } else console.error(err);
    return 2;
  }
}
