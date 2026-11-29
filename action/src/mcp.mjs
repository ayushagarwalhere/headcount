// headcount mcp: a Model Context Protocol server over stdio, so a coding agent can check its own
// edits against the experiment before it pushes.
//
// Zero dependencies. The wire format is newline-delimited JSON-RPC 2.0 on stdin / stdout; logs go
// to stderr only. The server is dual-era (modelcontextprotocol.io, "Versioning and Compatibility"):
//
//   modern  2026-07-28   no handshake; every request carries
//                        _meta["io.modelcontextprotocol/protocolVersion"] and
//                        _meta["io.modelcontextprotocol/clientCapabilities"]; `server/discover`
//                        lists versions and capabilities; results carry resultType "complete"
//   legacy  2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05
//                        `initialize` then `notifications/initialized`; `ping`
//
// Tools (cheap first):
//   explain_experiment  what the code must keep sending: flag, variations, metric events, traits
//   lint                the static pre-flight (headcount lint), well under a second
//   suggest_fix         one-click line fixes from a recorded run (src/suggest.mjs)
//   check               the full check (headcount run): Docker, minutes; progress notifications
//   mutate              mutation testing (headcount mutate, src/mutate.mjs); list mode needs no Docker
//
// `check` and `mutate` run the CLI as a child process, so nothing they print can reach stdout.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, statSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { lint, lintJson, RULES } from './lint.mjs';
import { validateSpec } from './spec.mjs';
import { segmentTraitKeys } from './causes.mjs';
import { loadDiff } from './diff.mjs';
import { buildSuggestions } from './suggest.mjs';
import { HeadcountError, setColour } from './ui.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const BIN = fileURLToPath(new URL('../bin/headcount.mjs', import.meta.url));

// The agent skill's fix text for every lint rule and run cause (skills/headcount-check). Optional:
// a copy of the package without the skill still serves, with the findings' own messages.
const helper = await import(new URL('../skills/headcount-check/scripts/check.mjs', import.meta.url).href).catch(() => ({}));
const LINT_FIX = helper.LINT_FIX ?? {};
const CAUSE_FIX = helper.CAUSE_FIX ?? {};
const ROW_FIX = helper.ROW_FIX ?? {};

export const PROTOCOL_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const SUPPORTED_VERSIONS = [PROTOCOL_VERSION, ...LEGACY_VERSIONS];
const META = {
  version: 'io.modelcontextprotocol/protocolVersion',
  capabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
};

export const ERR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  UNSUPPORTED_VERSION: -32022,
};

const SERVER_INFO = { name: 'headcount', title: 'Headcount', version: VERSION };
const CAPABILITIES = { tools: { listChanged: false } };
const INSTRUCTIONS = [
  'Headcount checks that a code change still lets Flagsmith count its A/B experiment.',
  'Call explain_experiment before editing code that reads the experiment flag, tracks events or identifies users: it names what must not change.',
  'Call lint after each such edit (under a second, no Docker) and fix every finding.',
  'Before you say the change is ready, call check when Docker is available (minutes). Only a passing check is green; a clean lint is "lint clean, full check not run".',
  'Never hand-edit .headcount/experiment.json and never ask for a Flagsmith admin key.',
].join(' ');

// ---- tools ---------------------------------------------------------------------------------

const cwdArg = {
  type: 'string',
  description: "Absolute path of the app's repository (the folder that holds .headcount/experiment.json).",
};
const experimentArg = { type: 'string', description: 'Experiment file relative to cwd. Default .headcount/experiment.json.' };
const baseArg = { type: 'string', description: 'Git ref the change is compared with (for example origin/main), so findings point at the changed line.' };
const diffArg = { type: 'string', description: 'A patch file to read the change from instead of git.' };

export const TOOLS = [
  {
    name: 'explain_experiment',
    title: 'Explain the experiment',
    description:
      "Read the committed experiment (.headcount/experiment.json) and say, in plain words, what the code must keep doing for Flagsmith to count it: the flag to read and its variations, each metric's exact event name, and the audience traits identify() must send. Call it before editing code that reads the flag, tracks events or identifies users, so you do not rename or drop any of them. Costs well under a second; reads files only, no Docker, no network.",
    inputSchema: {
      type: 'object',
      properties: { cwd: cwdArg, experiment: experimentArg },
      required: ['cwd'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'lint',
    title: 'Lint the experiment instrumentation',
    description:
      'Static pre-flight over the source: finds renamed or near-miss metric events, identify() after the flag read, a logout before the event, missing flushes, seconds timestamps, large payloads, traits the audience reads but the code never sets, and unkeyed variations. Returns each finding with file, line, rule and the fix to apply. Call it after every edit to code that reads the experiment flag, tracks events, identifies users or logs them out, and again after fixing. Costs under a second; no Docker, no network. A clean lint is a first opinion, not a green check: the verdict is the check tool.',
    inputSchema: {
      type: 'object',
      properties: { cwd: cwdArg, experiment: experimentArg, base: baseArg, diff_file: diffArg },
      required: ['cwd'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'check',
    title: 'Run the full Headcount check',
    description:
      "The verdict. Boots a throwaway open-source Flagsmith in Docker, recreates the experiment, drives the app's own end-to-end tests as tracer users and fails when Flagsmith does not count an arm. Returns pass or fail, the failing checks, each cause with file:line and its fix, and one-click line edits when a cause sits on a changed line. Requires Docker with Linux containers running; without it the tool returns an error saying so (report \"lint clean, full check not run\"). Long-running: 1 to 3 minutes with the pre-migrated image (`headcount prepare`), up to about 10 minutes on a cold machine; sends progress notifications when the request has a progressToken. Run lint first and only one check at a time. Pass test_command (the e2e command, as in the repository's Headcount workflow `test-command:` input) or driver \"http\".",
    inputSchema: {
      type: 'object',
      properties: {
        cwd: cwdArg,
        test_command: { type: 'string', description: 'The e2e test command, for example "npx playwright test tests/e2e/checkout.spec.mjs".' },
        driver: { type: 'string', enum: ['http'], description: 'Use .headcount/journey.json instead of a test command.' },
        workers: { type: 'integer', minimum: 1, description: 'Parallel test workers.' },
        experiment: experimentArg,
        base: baseArg,
        diff_file: diffArg,
        min_per_arm: { type: 'integer', minimum: 1, description: 'Tracers per arm (default 15).' },
        port: { type: 'integer', minimum: 1, maximum: 65534, description: 'Host port for Flagsmith (default 8300); the proxy takes port+1.' },
        out_dir: { type: 'string', description: 'Where result.json, summary.md and report.html go (default a new temp folder).' },
        replace_stack: { type: 'boolean', description: "Go ahead although a stack under Headcount's compose project is already up (it is removed). Only when the person said it is theirs to remove." },
      },
      required: ['cwd'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'suggest_fix',
    title: 'Suggest fixes from a recorded run',
    description:
      'Read a finished check (the result_dir that holds result.json) and return exact one-line edits for causes on lines the change added: a wrong event name, a renamed trait key or trait value case, a seconds timestamp. Anything else gets no suggestion (a wrong one-click fix is worse than none). Call it after a failed check if you want ready-made edits; pass base or diff_file so it knows the added lines (without either it uses uncommitted changes against HEAD). Costs under a second; no Docker.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: cwdArg,
        result_dir: { type: 'string', description: "A run's output folder (the check tool returns it), holding result.json." },
        base: baseArg,
        diff_file: diffArg,
      },
      required: ['cwd', 'result_dir'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'mutate',
    title: 'Mutation-test the experiment check',
    description:
      "Plants each known fault (event rename, late identify, dropped flush, renamed trait key, trait value case, seconds timestamp) into a scratch copy of the app, one call site at a time, and runs the full check on each to report how many the tests catch. With list true it only finds the mutants and returns their patches: under a second, no Docker. Without list it needs Docker and takes many minutes (one check per mutant); sends progress notifications. Use it to judge whether the e2e tests would catch a broken experiment, not on every edit.",
    inputSchema: {
      type: 'object',
      properties: {
        cwd: cwdArg,
        list: { type: 'boolean', description: 'Only find the mutants and return them; run nothing (default false).' },
        test_command: { type: 'string', description: 'The e2e test command (needed unless list is true or driver is "http").' },
        driver: { type: 'string', enum: ['http'] },
        only: { type: 'string', description: 'Comma-separated operators: event-rename, identify-late, drop-flush, trait-key, trait-value-case, timestamp-seconds.' },
        workers: { type: 'integer', minimum: 1 },
        experiment: experimentArg,
        out_dir: { type: 'string', description: 'Where mutate.json and the patches go (default a new temp folder).' },
      },
      required: ['cwd'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

/** A tool execution error: the agent reads it and can correct the call. */
class ToolError extends Error {
  constructor(message, structured = null) {
    super(message);
    this.structured = structured;
  }
}

/** Check arguments against a tool's (flat) input schema. Returns a problem or null. */
function argProblem(tool, args) {
  const { properties, required = [] } = tool.inputSchema;
  for (const k of required) if (args[k] === undefined || args[k] === '') return `"${k}" is required.`;
  for (const [k, v] of Object.entries(args)) {
    const p = properties[k];
    if (!p) return `Unknown argument "${k}". Known: ${Object.keys(properties).join(', ')}.`;
    if (p.type === 'integer' ? !Number.isInteger(v) : typeof v !== p.type) return `"${k}" must be ${p.type === 'integer' ? 'an integer' : `a ${p.type}`}.`;
    if (p.enum && !p.enum.includes(v)) return `"${k}" must be one of ${p.enum.join(', ')}.`;
    if (p.minimum !== undefined && v < p.minimum) return `"${k}" must be at least ${p.minimum}.`;
    if (p.maximum !== undefined && v > p.maximum) return `"${k}" must be at most ${p.maximum}.`;
  }
  return null;
}

function appDir(cwd) {
  const dir = resolve(cwd);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new ToolError(`cwd ${dir} is not a folder. Pass the absolute path of the app's repository.`);
  return dir;
}

const inApp = (dir, p) => (p === undefined ? undefined : isAbsolute(p) ? p : resolve(dir, p));

function readSpec(dir, experiment = '.headcount/experiment.json') {
  const file = resolve(dir, experiment);
  if (!existsSync(file)) throw new ToolError(`No experiment file at ${file}. The person runs \`headcount export\` once and commits .headcount/experiment.json; do not write it by hand.`);
  let spec;
  try {
    spec = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ToolError(`${file} is not valid JSON (${err.message}).`);
  }
  validateSpec(spec, experiment);
  return spec;
}

// ---- explain_experiment --------------------------------------------------------------------

const OPERATOR_WORDS = {
  EQUAL: (v) => `equal ${v}`,
  NOT_EQUAL: (v) => `not equal ${v}`,
  IN: (v) => `be one of ${String(v).split(',').map((x) => x.trim()).join(', ')}`,
  NOT_IN: (v) => `not be one of ${String(v).split(',').map((x) => x.trim()).join(', ')}`,
  CONTAINS: (v) => `contain ${v}`,
  NOT_CONTAINS: (v) => `not contain ${v}`,
  REGEX: (v) => `match the pattern ${v}`,
  GREATER_THAN: (v) => `be greater than ${v}`,
  GREATER_THAN_INCLUSIVE: (v) => `be at least ${v}`,
  LESS_THAN: (v) => `be less than ${v}`,
  LESS_THAN_INCLUSIVE: (v) => `be at most ${v}`,
  IS_SET: () => 'be set',
  IS_NOT_SET: () => 'not be set',
  MODULO: (v) => `pass the modulo rule ${v}`,
};

function conditionsOf(segment) {
  const out = [];
  const walk = (rules) => {
    for (const r of rules ?? []) {
      for (const c of r.conditions ?? []) {
        if (c.operator === 'PERCENTAGE_SPLIT') out.push({ trait: null, operator: c.operator, value: c.value, words: `a ${c.value}% percentage split of identities (no trait needed)` });
        else if (c.property) {
          const words = (OPERATOR_WORDS[c.operator] ?? ((v) => `${c.operator} ${v}`))(c.value);
          out.push({ trait: c.property, operator: c.operator, value: c.value ?? null, words: `trait \`${c.property}\` must ${words}` });
        }
      }
      walk(r.rules);
    }
  };
  walk(segment?.rules);
  return out;
}

export function explainExperiment({ cwd, experiment }) {
  const dir = appDir(cwd);
  const spec = readSpec(dir, experiment);
  const { feature, experiment: exp, metrics } = spec;
  const rollout = exp.rollout ?? {};
  const split = rollout.split ?? {};
  const variations = feature.variations.map((v) => ({ key: v.key ?? null, value: v.value, split: split[v.key] ?? null }));
  const audienceNames = rollout.audience?.segments ?? [];
  const audience = (spec.segments ?? []).filter((s) => audienceNames.includes(s.name));
  const segments = audience.map((s) => ({ name: s.name, conditions: conditionsOf(s) }));
  const traits = [...new Set(audience.flatMap(segmentTraitKeys))];
  let sentNow = null;
  try {
    sentNow = lint({ cwd: dir, experiment: experiment ?? '.headcount/experiment.json' }).sent;
  } catch {
    // explaining needs only the file; where the code sends events is a bonus
  }

  const rules = [
    `Read the flag \`${feature.name}\` by that exact name. Control serves ${JSON.stringify(feature.control_value ?? rollout.value?.value ?? null)}; ${variations.map((v) => `variation \`${v.key}\` serves ${JSON.stringify(v.value)}${v.split != null ? ` (${v.split}% of the experiment)` : ''}`).join('; ')}.`,
    'Identify the user (identify(id, traits)) before the flag is read, on every path that reaches the read, or the exposure is anonymous and not counted.',
  ];
  if (segments.length) {
    rules.push(
      `Only users in the audience (${rollout.audience?.match === 'all' ? 'all of' : 'any of'}: ${segments.map((s) => s.name).join(', ')}) are enrolled. The identify traits must carry ${traits.map((t) => `\`${t}\``).join(', ')} with these exact keys: ${segments.flatMap((s) => s.conditions.map((c) => c.words)).join('; ')}. Renaming a trait key or changing a value's case drops users out of the experiment.`,
    );
  }
  for (const m of metrics) {
    const where = sentNow?.[m.event];
    rules.push(
      `Metric "${m.name}" counts the event \`${m.event}\` (${m.aggregation}, expected to go ${m.direction ?? m.expected_direction ?? 'either way'}). Send exactly \`${m.event}\`: same case, same separators, in every arm${where?.length ? `. Sent today at ${where.join(', ')}` : '. Lint found no code that sends it today'}.`,
    );
  }
  rules.push(
    'Track the event, then flush (await flushEvents() in the browser, close() on a server SDK), and only then log out or reset the identity.',
    'Server-side event posts send timestamp in milliseconds (Date.now()), not seconds. Keep images and base64 out of event metadata.',
    'Never hand-edit .headcount/experiment.json: it is an export of the live experiment.',
  );
  const structured = {
    experiment: exp.name,
    hypothesis: exp.hypothesis ?? null,
    flag: feature.name,
    control_value: feature.control_value ?? null,
    variations,
    rollout_percentage: rollout.rollout_percentage ?? null,
    enabled: rollout.enabled ?? null,
    audience: { match: rollout.audience?.match ?? null, segments },
    traits,
    metrics: metrics.map((m) => ({ name: m.name, event: m.event, aggregation: m.aggregation, direction: m.direction ?? m.expected_direction ?? null, sent_at: sentNow?.[m.event] ?? [] })),
    rules,
  };
  const text = [`Experiment "${exp.name}" on flag \`${feature.name}\`${exp.hypothesis ? `. Hypothesis: ${exp.hypothesis}` : ''}`, '', 'For Flagsmith to keep counting it, the code must:', ...rules.map((r) => `- ${r}`)].join('\n');
  return { text, structured };
}

// ---- lint ----------------------------------------------------------------------------------

export function lintTool({ cwd, experiment, base, diff_file: diffFile }) {
  const dir = appDir(cwd);
  const r = lint({ cwd: dir, experiment: experiment ?? '.headcount/experiment.json', base, diffFile: inApp(dir, diffFile) });
  const j = lintJson(r);
  const findings = j.findings.map((f) => ({
    file: f.location?.file ?? null,
    line: f.location?.line ?? null,
    rule: f.rule,
    level: f.level,
    cause: f.cause ?? null,
    title: f.title ?? RULES[f.rule] ?? f.rule,
    message: f.message,
    fix: LINT_FIX[f.rule]?.fix ?? 'Read the message; if the fix is not clear, ask the person.',
    ...(LINT_FIX[f.rule]?.ask ? { ask_the_person: LINT_FIX[f.rule].ask } : {}),
    code: f.location?.text ?? null,
    change: f.change ? { file: f.change.file, line: f.change.line, kind: f.change.kind === 'del' ? 'removed' : 'added', text: f.change.text } : null,
  }));
  const structured = { ok: j.ok, errors: j.errors, warnings: j.warnings, files: j.files, ms: j.ms, experiment: j.experiment, findings, sent: j.sent, unmatchedEvents: j.unmatchedEvents, dynamicEvents: j.dynamicEvents };
  const lines = [`headcount lint: ${j.errors} error${j.errors === 1 ? '' : 's'}, ${j.warnings} warning${j.warnings === 1 ? '' : 's'} (${j.files} files, ${j.ms} ms).`];
  for (const f of findings) {
    lines.push('', `${f.level.toUpperCase()} ${f.rule}${f.file ? ` at ${f.file}:${f.line}` : ''}`, `  ${f.message}`, `  fix: ${f.fix}`);
    if (f.ask_the_person) lines.push(`  ask the person: ${f.ask_the_person}`);
    if (f.change) lines.push(`  in this change: ${f.change.file}:${f.change.line} (${f.change.kind}) ${String(f.change.text).trim()}`);
  }
  if (j.dynamicEvents.length) lines.push('', `${j.dynamicEvents.length} trackEvent call(s) use a computed name lint cannot read; only the check can verify them.`);
  lines.push('', j.ok ? 'Lint is clean. This is a first opinion: only a passing check is green.' : 'Fix each error, then call lint again.');
  return { text: lines.join('\n'), structured };
}

// ---- suggest_fix ---------------------------------------------------------------------------

function suggestionsFor(dir, resultDir, { base, diffFile }) {
  const file = join(resultDir, 'result.json');
  if (!existsSync(file)) throw new ToolError(`No result.json in ${resultDir}: that run did not reach a verdict.`);
  const result = JSON.parse(readFileSync(file, 'utf8'));
  let spec = result.spec;
  for (const p of [join(resultDir, 'experiment.json'), join(dir, '.headcount', 'experiment.json')]) {
    if (spec) break;
    if (existsSync(p)) spec = JSON.parse(readFileSync(p, 'utf8'));
  }
  const diff = loadDiff({ diffFile, base, cwd: dir });
  const list = buildSuggestions(result, diff, { spec }).map((s) => ({ file: s.path, line: s.line, cause: s.fix.id, old: s.fix.old, new: s.fix.new, reason: s.fix.reason }));
  return { result, list, diffLines: diff.length };
}

export function suggestFix({ cwd, result_dir: resultDir, base, diff_file: diffFile }) {
  const dir = appDir(cwd);
  const { result, list, diffLines } = suggestionsFor(dir, inApp(dir, resultDir), { base, diffFile: inApp(dir, diffFile) });
  const lines = [];
  if (result.passed) lines.push('That run passed: nothing to fix.');
  else if (!list.length) {
    lines.push('No one-click fix: no cause is an exact, mechanical edit of a line this change added.');
    if (!diffLines) lines.push('No changed lines were found: pass base (for example origin/main) or diff_file.');
    lines.push('Fix each cause by hand (the check tool returns each with its fix).');
  } else {
    lines.push(`${list.length} suggested edit${list.length === 1 ? '' : 's'}:`);
    for (const s of list) lines.push(`- ${s.file}:${s.line} (${s.cause}) ${s.reason}`, `  replace: ${s.old.trim()}`, `  with:    ${s.new.trim()}`);
  }
  return { text: lines.join('\n'), structured: { passed: Boolean(result.passed), suggestions: list } };
}

// ---- check and mutate (child processes) ----------------------------------------------------

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

function docker(args, env) {
  const bin = env.HEADCOUNT_CHECK_DOCKER || 'docker';
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || r.error?.message || '' };
}

function dockerPreflight({ replaceStack, env }) {
  const probe = docker(['info', '--format', '{{.ServerVersion}}'], env);
  if (!probe.ok) {
    throw new ToolError(
      `Docker is not available (${probe.err.split('\n')[0] || 'docker info failed'}), so the full check cannot run here. Do not report the experiment as checked: report the lint result and "full check not run: no Docker". CI runs the full check on the pull request.`,
      { verdict: 'not-run', reason: 'no-docker' },
    );
  }
  const project = env.HEADCOUNT_COMPOSE_PROJECT ?? 'headcount';
  const up = docker(['ps', '-q', '--filter', `label=com.docker.compose.project=${project}`], env);
  if (up.ok && up.out && !replaceStack) {
    throw new ToolError(
      `A stack with compose project "${project}" is already running. Headcount removes it before booting, and it may be someone else's run. Ask the person; call again with replace_stack true only if they say it is theirs to remove.`,
      { verdict: 'not-run', reason: 'stack-running' },
    );
  }
}

/** Run the CLI; stderr lines become progress. Resolves { code, stdout, tail }. */
function runCli(args, { progress, signal, env }) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, NO_COLOR: '1' }, windowsHide: true });
    let stdout = '';
    const tail = [];
    child.stdout.on('data', (d) => (stdout += d));
    createInterface({ input: child.stderr }).on('line', (raw) => {
      const line = stripAnsi(raw).trimEnd();
      if (!line.trim()) return;
      tail.push(line);
      if (tail.length > 60) tail.shift();
      progress(line.replace(/^\[\s*[^\]]*\]\s*/, '').trim());
    });
    const kill = () => child.kill('SIGINT');
    signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (err) => {
      tail.push(err.message);
      done({ code: 2, stdout, tail });
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', kill);
      done({ code: code ?? 2, stdout, tail });
    });
  });
}

const couldNotRun = (what, tail) =>
  `${what} could not run (exit 2). This is not a verdict on the experiment.\n${tail.filter((l) => /headcount|next:|error|Error/.test(l)).slice(-8).join('\n') || tail.slice(-8).join('\n')}`;

export async function checkTool(args, ctx) {
  const dir = appDir(args.cwd);
  if (!args.test_command && args.driver !== 'http') {
    throw new ToolError('check needs test_command (the e2e command the Headcount workflow uses, its `test-command:` input in .github/workflows/*.yml) or driver "http". If the repository has neither, the tests are not set up as tracers yet: ask the person.');
  }
  readSpec(dir, args.experiment);
  dockerPreflight({ replaceStack: args.replace_stack, env: ctx.env });
  const outDir = args.out_dir ? inApp(dir, args.out_dir) : mkdtempSync(join(tmpdir(), 'headcount-mcp-'));
  const argv = ['run', '--json', '--no-color', '--cwd', dir, '--out-dir', outDir];
  if (args.test_command) argv.push('--test-command', args.test_command);
  if (args.driver) argv.push('--driver', args.driver);
  if (args.workers) argv.push('--workers', String(args.workers));
  if (args.experiment) argv.push('--experiment', args.experiment);
  if (args.base) argv.push('--base', args.base);
  if (args.diff_file) argv.push('--diff-file', inApp(dir, args.diff_file));
  if (args.min_per_arm) argv.push('--min-per-arm', String(args.min_per_arm));
  if (args.port) argv.push('--port', String(args.port));
  ctx.progress('starting headcount run');
  const { code, tail } = await runCli(argv, ctx);
  const resultFile = join(outDir, 'result.json');
  if (code === 2 || !existsSync(resultFile)) throw new ToolError(couldNotRun('Headcount', tail), { verdict: 'not-run', exit: code, out_dir: outDir });
  const r = JSON.parse(readFileSync(resultFile, 'utf8'));
  let suggestions = [];
  if (!r.passed) {
    try {
      suggestions = suggestionsFor(dir, outDir, { base: args.base, diffFile: inApp(dir, args.diff_file) }).list;
    } catch {
      // suggestions are a convenience
    }
  }
  const failing = (r.rows ?? []).filter((x) => x.status === 'fail').map((x) => ({ check: x.id, arm: x.arm ?? null, metric: x.metric ?? null, text: x.text, ...(r.causes?.length ? {} : { fix: ROW_FIX[x.id]?.fix ?? null }) }));
  const causes = (r.causes ?? []).map((cz) => ({
    id: cz.id,
    because: cz.because,
    file: cz.location?.file ?? null,
    line: cz.location?.line ?? null,
    code: cz.location?.text ?? null,
    change: cz.location?.kind ? (cz.location.kind === 'del' ? 'removed' : 'added') : null,
    fix: CAUSE_FIX[cz.id]?.fix ?? 'Unknown cause id: show the person summary.md and ask.',
    ...(CAUSE_FIX[cz.id]?.ask ? { ask_the_person: CAUSE_FIX[cz.id].ask } : {}),
  }));
  const structured = {
    verdict: r.passed ? 'pass' : 'fail',
    passed: Boolean(r.passed),
    exit: code,
    run: r.run,
    tracers: r.tracers ?? null,
    unfinished: r.unfinished ?? 0,
    seconds: typeof r.timing?.total === 'number' ? Math.round(r.timing.total / 100) / 10 : null,
    failing,
    causes,
    suggestions,
    notes: r.notes ?? [],
    out_dir: outDir,
    files: { result: resultFile, summary: join(outDir, 'summary.md'), report: join(outDir, 'report.html') },
  };
  const lines = [`${r.passed ? 'PASS' : 'FAIL'}: headcount run exit ${code}, ${r.tracers ?? '?'} tracers${structured.seconds != null ? `, ${structured.seconds} s boot to verdict` : ''}.`];
  for (const f of failing) lines.push(`failing: ${f.check}${f.arm ? ` ${f.arm}` : ''}${f.metric ? ` ${f.metric}` : ''}: ${f.text}`);
  for (const cz of causes) {
    lines.push(`cause ${cz.id}${cz.file ? ` at ${cz.file}:${cz.line}` : ''}: ${cz.because}`, `  fix: ${cz.fix}`);
    if (cz.ask_the_person) lines.push(`  ask the person: ${cz.ask_the_person}`);
  }
  for (const s of suggestions) lines.push(`suggested edit ${s.file}:${s.line}: ${s.old.trim()}  ->  ${s.new.trim()}`);
  if (failing.length && !causes.length) lines.push('No cause was named: do not guess a fix. Show the person summary.md and ask.');
  lines.push(`files: ${structured.files.summary}, ${resultFile}`);
  if (!r.passed) lines.push('After fixing, call lint, then check again.');
  return { text: lines.join('\n'), structured };
}

export async function mutateTool(args, ctx) {
  const dir = appDir(args.cwd);
  readSpec(dir, args.experiment);
  if (!args.list && !args.test_command && args.driver !== 'http') throw new ToolError('mutate needs test_command or driver "http", or list true to only find the mutants.');
  if (!args.list) dockerPreflight({ replaceStack: false, env: ctx.env });
  const outDir = args.out_dir ? inApp(dir, args.out_dir) : mkdtempSync(join(tmpdir(), 'headcount-mcp-mutate-'));
  const argv = ['mutate', '--json', '--no-color', '--cwd', dir, '--out-dir', outDir];
  if (args.list) argv.push('--list');
  if (args.test_command) argv.push('--test-command', args.test_command);
  if (args.driver) argv.push('--driver', args.driver);
  if (args.only) argv.push('--only', args.only);
  if (args.workers) argv.push('--workers', String(args.workers));
  if (args.experiment) argv.push('--experiment', args.experiment);
  const { code, stdout, tail } = await runCli(argv, ctx);
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new ToolError(couldNotRun('headcount mutate', tail), { exit: code });
  }
  const mutants = (report.mutants ?? []).map((m) => ({ id: m.id, operator: m.operator, cause: m.cause, file: m.file, line: m.line, description: m.description, status: m.status, ...(args.list ? { patch: m.patch } : {}) }));
  const structured = { exit: code, list_only: Boolean(report.listOnly), headline: report.headline ?? null, score: report.score ?? null, mutants, skipped: report.skipped ?? [], out_dir: outDir };
  const lines = [report.listOnly ? `${mutants.length} mutants found (nothing run).` : report.headline ?? `headcount mutate exit ${code}.`];
  for (const m of mutants) lines.push(`- ${m.id} ${m.file}:${m.line} ${m.status}: ${m.description}`);
  if (code === 2 && !report.listOnly) lines.push(couldNotRun('headcount mutate', tail));
  return { text: lines.join('\n'), structured, isError: code === 2 && !report.listOnly };
}

const HANDLERS = { explain_experiment: explainExperiment, lint: lintTool, check: checkTool, suggest_fix: suggestFix, mutate: mutateTool };
// One Docker check at a time: they share the compose project and the port.
const LONG = new Set(['check', 'mutate']);

// ---- JSON-RPC ------------------------------------------------------------------------------

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/**
 * A server bound to a `write(message)` function. `handle(line)` takes one line of input.
 * Exposed for tests; `serveStdio` wires it to the process streams.
 */
export function createServer({ write, env = process.env } = {}) {
  const inFlight = new Map(); // request id -> AbortController
  let busy = null; // the running long tool
  const send = (msg) => write(JSON.stringify(msg));
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });

  /** Modern requests carry their protocol version; legacy ones (after initialize) do not. */
  function era(params, method) {
    const meta = params?._meta;
    if (meta && Object.hasOwn(meta, META.version)) {
      const v = meta[META.version];
      if (!SUPPORTED_VERSIONS.includes(v)) throw new RpcError(ERR.UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: v });
      if (!meta[META.capabilities] || typeof meta[META.capabilities] !== 'object') throw new RpcError(ERR.INVALID_PARAMS, `Missing _meta["${META.capabilities}"]: every request in protocol ${v} carries the client's capabilities.`);
      return 'modern';
    }
    if (method === 'server/discover') throw new RpcError(ERR.INVALID_PARAMS, `server/discover needs _meta["${META.version}"] and _meta["${META.capabilities}"].`);
    return 'legacy';
  }

  const complete = (mode, result) => (mode === 'modern' ? { resultType: 'complete', ...result, _meta: { ...(result._meta ?? {}), [META.serverInfo]: SERVER_INFO } } : result);

  async function callTool(params, id, mode) {
    if (!params || typeof params.name !== 'string') throw new RpcError(ERR.INVALID_PARAMS, 'tools/call needs params.name.');
    const tool = TOOLS.find((t) => t.name === params.name);
    if (!tool) throw new RpcError(ERR.INVALID_PARAMS, `Unknown tool: ${params.name}`, { known: TOOLS.map((t) => t.name) });
    const args = params.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new RpcError(ERR.INVALID_PARAMS, 'tools/call params.arguments must be an object.');
    const toolResult = (text, structured, isError = false) => complete(mode, { content: [{ type: 'text', text }], ...(structured ? { structuredContent: structured } : {}), isError });
    const problem = argProblem(tool, args);
    if (problem) return toolResult(`${tool.name}: ${problem}`, null, true);
    const token = params._meta?.progressToken;
    let step = 0;
    const progress = (message) => {
      if (token === undefined || !inFlight.has(id) || inFlight.get(id).signal.aborted) return;
      step += 1;
      send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: step, message } });
    };
    if (LONG.has(tool.name)) {
      if (busy) return toolResult(`A ${busy} is already running from this server; wait for it to finish (one Docker check at a time).`, null, true);
      if (!(tool.name === 'mutate' && args.list)) busy = tool.name;
    }
    try {
      const out = await HANDLERS[tool.name](args, { progress, signal: inFlight.get(id)?.signal, env });
      return toolResult(out.text, out.structured, Boolean(out.isError));
    } catch (err) {
      if (err instanceof ToolError) return toolResult(err.message, err.structured, true);
      if (err instanceof HeadcountError) return toolResult(`${err.message}${err.hint ? `\nnext: ${err.hint}` : ''}`, null, true);
      throw err;
    } finally {
      if (busy === tool.name) busy = null;
    }
  }

  async function dispatch(msg) {
    const { id, method, params } = msg;
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        const protocolVersion = LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0];
        return { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS };
      }
      case 'ping':
        return complete(era(params, method), {});
      case 'server/discover':
        era(params, method);
        return complete('modern', { supportedVersions: SUPPORTED_VERSIONS, capabilities: CAPABILITIES, instructions: INSTRUCTIONS, ttlMs: 3_600_000, cacheScope: 'public' });
      case 'tools/list': {
        const mode = era(params, method);
        return complete(mode, { tools: TOOLS, ...(mode === 'modern' ? { ttlMs: 3_600_000, cacheScope: 'public' } : {}) });
      }
      case 'tools/call':
        return callTool(params, id, era(params, method));
      default:
        throw new RpcError(ERR.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  function notification(method, params) {
    if (method === 'notifications/cancelled') {
      const ctl = inFlight.get(params?.requestId);
      if (ctl) ctl.abort();
    }
    // notifications/initialized and anything else: nothing to do
  }

  /** Handle one line. Resolves when the request it carried is answered. */
  async function handle(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      return fail(null, ERR.PARSE, `Parse error: ${err.message}`);
    }
    if (Array.isArray(msg)) return fail(null, ERR.INVALID_REQUEST, 'Batched requests are not supported; send one JSON-RPC message per line.');
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return fail(validId(msg?.id) ? msg.id : null, ERR.INVALID_REQUEST, 'Invalid request: expected a JSON-RPC 2.0 object.');
    if (msg.method === undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) return; // a response; this server sends no requests
    if (typeof msg.method !== 'string') return fail(validId(msg.id) ? msg.id : null, ERR.INVALID_REQUEST, 'Invalid request: "method" must be a string.');
    if (!Object.hasOwn(msg, 'id')) return notification(msg.method, msg.params);
    if (!validId(msg.id)) return fail(null, ERR.INVALID_REQUEST, 'Invalid request: "id" must be a string or an integer.');
    if (msg.params !== undefined && (typeof msg.params !== 'object' || msg.params === null || Array.isArray(msg.params))) return fail(msg.id, ERR.INVALID_PARAMS, '"params" must be an object.');
    const ctl = new AbortController();
    inFlight.set(msg.id, ctl);
    try {
      const result = await dispatch(msg);
      if (!ctl.signal.aborted) reply(msg.id, result);
    } catch (err) {
      if (ctl.signal.aborted) return;
      if (err instanceof RpcError) fail(msg.id, err.code, err.message, err.data);
      else fail(msg.id, ERR.INTERNAL, `Internal error: ${err?.message ?? err}`);
    } finally {
      inFlight.delete(msg.id);
    }
  }

  return { handle, cancelAll: () => inFlight.forEach((c) => c.abort()), get inFlight() { return inFlight.size; } };
}

const validId = (id) => typeof id === 'string' || Number.isInteger(id);

/** Serve on stdin / stdout until stdin closes. */
export function serveStdio({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const server = createServer({ write: (s) => output.write(`${s}\n`), env });
  const pending = new Set();
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const p = server.handle(line).catch((err) => console.error(`headcount mcp: ${err?.stack ?? err}`));
    pending.add(p);
    p.finally(() => pending.delete(p));
  });
  return new Promise((done) => {
    rl.on('close', async () => {
      // stdin closed: the client is shutting down. Stop running checks (their stack is removed
      // by the next run if teardown does not finish) and exit.
      server.cancelAll();
      await Promise.allSettled([...pending]);
      done(0);
    });
  });
}

export const MCP_HELP = `mcp  A Model Context Protocol server on stdio (JSON-RPC 2.0, one message per line), so a
     coding agent can check its own edits against the experiment before it pushes.
     Protocol ${PROTOCOL_VERSION} (per-request metadata, server/discover), and the initialize
     handshake for ${LEGACY_VERSIONS.join(', ')}.
  Tools
    explain_experiment   the flag, variations, metric events and audience traits the code must keep
    lint                 static pre-flight, under a second, no Docker
    check                the full check (headcount run): Docker, minutes, progress notifications
    suggest_fix          one-click line edits from a recorded run
    mutate               mutation testing (list mode needs no Docker)
  Client configuration (any MCP client that launches stdio servers):
    { "mcpServers": { "headcount": { "command": "npx", "args": ["-y", "github:ayushagarwalhere/headcount", "mcp"] } } }
  Logs go to stderr; stdout carries only protocol messages. See docs/mcp.md.`;

/** `headcount mcp` */
export async function mcpCommand(argv = []) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(MCP_HELP);
    return 0;
  }
  if (argv.length) {
    console.error(`headcount mcp: unknown option ${argv[0]}\n\n${MCP_HELP}`);
    return 2;
  }
  setColour(false);
  // stdout belongs to the protocol: anything that logs goes to stderr instead.
  console.log = console.info = console.warn = console.debug = (...a) => console.error(...a);
  return serveStdio();
}
