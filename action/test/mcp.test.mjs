// `headcount mcp`: the Model Context Protocol server, spawned as a child process the way an MCP
// client launches it, spoken to over stdin / stdout. Lint runs for real against the sample app
// (clean) and against a scratch copy with sample-app/faults/event-name-case.patch applied. Nothing
// here starts Docker: `check` is called with a docker binary that does not exist.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const action = fileURLToPath(new URL('../', import.meta.url));
const BIN = join(action, 'bin', 'headcount.mjs');
const APP = join(action, '..', 'sample-app');
const PATCH = join(APP, 'faults', 'event-name-case.patch');
const skip = existsSync(join(APP, '.headcount', 'experiment.json')) ? false : 'sample-app not present';
const MODERN = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

/** A server child process and a request helper that matches replies by id. */
function startServer(env = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const waiting = new Map();
  const notes = [];
  const raw = [];
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  createInterface({ input: child.stdout }).on('line', (line) => {
    raw.push(line);
    const msg = JSON.parse(line); // every stdout line must be a JSON-RPC message
    if (msg.id !== undefined && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    } else notes.push(msg);
  });
  let next = 1;
  const send = (obj) => child.stdin.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`);
  const request = (method, params, id = next++) =>
    new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`no reply to ${method} (stderr: ${stderr})`)), 20_000);
      waiting.set(id, (m) => (clearTimeout(timer), res(m)));
      send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    });
  const nextUnmatched = (pred) =>
    new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('no matching message')), 10_000);
      const poll = setInterval(() => {
        const m = notes.find(pred);
        if (m) {
          clearInterval(poll);
          clearTimeout(timer);
          res(m);
        }
      }, 20);
    });
  const close = () =>
    new Promise((res) => {
      child.on('close', (code) => res(code));
      child.stdin.end();
    });
  return { child, send, request, notes, raw, close, nextUnmatched, stderr: () => stderr };
}

/** Apply a unified patch's -/+ lines to a copy of the app (what `git apply --directory` would do here). */
function applyPatch(dir, patchText) {
  let file = null;
  const edits = new Map();
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).trim().replace(/^b\//, '');
      edits.set(file, edits.get(file) ?? { del: [], add: [] });
    } else if (file && line.startsWith('-') && !line.startsWith('---')) edits.get(file).del.push(line.slice(1));
    else if (file && line.startsWith('+')) edits.get(file).add.push(line.slice(1));
  }
  for (const [rel, { del, add }] of edits) {
    const p = join(dir, rel);
    let text = readFileSync(p, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const from = del.join(eol);
    assert.ok(text.includes(from), `patch context found in ${rel}`);
    text = text.replace(from, add.join(eol));
    writeFileSync(p, text);
  }
}

let server;
let faulty;

before(() => {
  if (skip) return;
  server = startServer({ HEADCOUNT_CHECK_DOCKER: 'headcount-no-such-docker-binary' });
  faulty = mkdtempSync(join(tmpdir(), 'headcount-mcp-test-'));
  cpSync(APP, faulty, { recursive: true, filter: (src) => !/[\\/](node_modules|\.run|test-results|scene-src)([\\/]|$)/.test(src.slice(APP.length)) });
  applyPatch(faulty, readFileSync(PATCH, 'utf8'));
});

after(async () => {
  if (server) await server.close();
  if (faulty) rmSync(faulty, { recursive: true, force: true });
});

test('mcp --help prints the usage and exits 0', () => {
  const r = spawnSync(process.execPath, [BIN, 'mcp', '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Model Context Protocol/);
  assert.match(r.stdout, /mcpServers/);
  const top = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.match(top.stdout, /headcount mcp/);
});

test('initialize (legacy handshake) negotiates a version and names the server', { skip }, async () => {
  const r = await server.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(r.result.protocolVersion, '2025-11-25');
  assert.equal(r.result.serverInfo.name, 'headcount');
  assert.deepEqual(r.result.capabilities.tools, { listChanged: false });
  assert.match(r.result.instructions, /lint/);
  server.send({ jsonrpc: '2.0', method: 'notifications/initialized' }); // no reply
  const old = await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.equal(old.result.protocolVersion, '2025-06-18');
  const unknown = await server.request('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
  assert.equal(unknown.result.protocolVersion, '2025-11-25', 'an unknown version gets the latest legacy one');
  const ping = await server.request('ping');
  assert.deepEqual(ping.result, {});
});

test('modern requests: server/discover, per-request metadata, version errors', { skip }, async () => {
  const d = await server.request('server/discover', { _meta: MODERN });
  assert.equal(d.result.resultType, 'complete');
  assert.ok(d.result.supportedVersions.includes('2026-07-28'));
  assert.equal(d.result._meta['io.modelcontextprotocol/serverInfo'].name, 'headcount');
  const list = await server.request('tools/list', { _meta: MODERN });
  assert.equal(list.result.resultType, 'complete');
  assert.ok(list.result.tools.length >= 4);
  const bad = await server.request('tools/list', { _meta: { ...MODERN, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  assert.equal(bad.error.code, -32022);
  assert.equal(bad.error.data.requested, '1900-01-01');
  assert.ok(bad.error.data.supported.includes('2026-07-28'));
  const noCaps = await server.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
  assert.equal(noCaps.error.code, -32602);
});

test('tools/list: lint, explain_experiment, check, suggest_fix with schemas and costs', { skip }, async () => {
  const r = await server.request('tools/list');
  const tools = Object.fromEntries(r.result.tools.map((t) => [t.name, t]));
  for (const name of ['lint', 'explain_experiment', 'check', 'suggest_fix']) {
    assert.ok(tools[name], `${name} is listed`);
    assert.equal(tools[name].inputSchema.type, 'object');
    assert.ok(tools[name].inputSchema.required.includes('cwd'));
  }
  assert.match(tools.lint.description, /under a second/);
  assert.match(tools.check.description, /Docker/);
  assert.match(tools.check.description, /minutes/);
  assert.deepEqual(tools.suggest_fix.inputSchema.required, ['cwd', 'result_dir']);
});

test('lint on the sample app is clean', { skip }, async () => {
  const r = await server.request('tools/call', { name: 'lint', arguments: { cwd: APP } });
  assert.equal(r.result.isError, false);
  assert.equal(r.result.structuredContent.ok, true);
  assert.deepEqual(r.result.structuredContent.findings, []);
  assert.match(r.result.content[0].text, /0 errors/);
});

test('lint on a copy with event-name-case.patch finds the event name, with file, line and fix', { skip }, async () => {
  const r = await server.request('tools/call', { name: 'lint', arguments: { cwd: faulty } });
  assert.equal(r.result.isError, false, 'findings are a result, not a tool error');
  const s = r.result.structuredContent;
  assert.equal(s.ok, false);
  const f = s.findings.find((x) => x.cause === 'event-name');
  assert.ok(f, `an event-name finding (got ${JSON.stringify(s.findings)})`);
  assert.equal(f.file, 'public/lib/store.mjs');
  assert.equal(f.line, 5);
  assert.match(f.rule, /metric-event-not-sent|event-near-miss/);
  assert.match(f.message, /checkoutCompleted/);
  assert.ok(f.fix.length > 20, 'fix text from the agent skill');
  assert.match(r.result.content[0].text, /public\/lib\/store\.mjs:5/);
});

test('explain_experiment names the flag, variations, metric events and traits', { skip }, async () => {
  const r = await server.request('tools/call', { name: 'explain_experiment', arguments: { cwd: APP } });
  const s = r.result.structuredContent;
  assert.equal(s.flag, 'paypal_button');
  assert.deepEqual(s.variations.map((v) => v.key), ['show-paypal']);
  assert.deepEqual(s.metrics.map((m) => m.event), ['checkout_completed']);
  assert.deepEqual(s.traits, ['country']);
  assert.match(r.result.content[0].text, /checkout_completed/);
  assert.match(r.result.content[0].text, /GB, US, DE/);
});

test('suggest_fix turns a recorded event-name cause on an added line into an exact edit', { skip }, async () => {
  const runDir = join(faulty, '.run', 'mcp-recorded');
  mkdirSync(runDir, { recursive: true });
  const line = "export const CONVERSION_EVENT = 'checkoutCompleted';";
  writeFileSync(
    join(runDir, 'result.json'),
    JSON.stringify({ run: 'rec', passed: false, rows: [], causes: [{ id: 'event-name', because: 'Metric expects checkout_completed, app sends checkoutCompleted.', location: { file: 'public/lib/store.mjs', line: 5, text: line, kind: 'add' } }] }),
  );
  const r = await server.request('tools/call', { name: 'suggest_fix', arguments: { cwd: faulty, result_dir: runDir, diff_file: PATCH } });
  assert.equal(r.result.isError, false);
  const [s] = r.result.structuredContent.suggestions;
  assert.equal(s.file, 'public/lib/store.mjs');
  assert.equal(s.line, 5);
  assert.equal(s.new.trim(), "export const CONVERSION_EVENT = 'checkout_completed';");
});

test('check without Docker is a tool error that says so', { skip }, async () => {
  const r = await server.request('tools/call', { name: 'check', arguments: { cwd: APP, test_command: 'npx playwright test' } });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /Docker is not available/);
  assert.equal(r.result.structuredContent.reason, 'no-docker');
  const noCmd = await server.request('tools/call', { name: 'check', arguments: { cwd: APP } });
  assert.equal(noCmd.result.isError, true);
  assert.match(noCmd.result.content[0].text, /test_command/);
});

test('mutate list mode finds mutants without Docker', { skip }, async () => {
  const out = join(faulty, '.run', 'mcp-mutate');
  const r = await server.request('tools/call', { name: 'mutate', arguments: { cwd: APP, list: true, out_dir: out } });
  assert.equal(r.result.isError, false, r.result.content[0].text);
  assert.ok(r.result.structuredContent.mutants.length > 0);
  assert.ok(r.result.structuredContent.mutants.every((m) => m.patch));
});

test('errors: unknown tool, bad arguments, unknown method, parse error, invalid request', { skip }, async () => {
  const unknown = await server.request('tools/call', { name: 'deploy_to_prod', arguments: {} });
  assert.equal(unknown.error.code, -32602);
  assert.match(unknown.error.message, /Unknown tool/);
  const missing = await server.request('tools/call', { name: 'lint', arguments: {} });
  assert.equal(missing.result.isError, true, 'argument problems are tool errors the agent can correct');
  assert.match(missing.result.content[0].text, /cwd/);
  const extra = await server.request('tools/call', { name: 'lint', arguments: { cwd: APP, verbose: true } });
  assert.equal(extra.result.isError, true);
  const nofolder = await server.request('tools/call', { name: 'lint', arguments: { cwd: join(faulty, 'nope') } });
  assert.equal(nofolder.result.isError, true);
  const method = await server.request('resources/list');
  assert.equal(method.error.code, -32601);
  server.send('{"jsonrpc":"2.0","id":');
  const parse = await server.nextUnmatched((m) => m.error?.code === -32700);
  assert.equal(parse.id, null);
  server.send({ jsonrpc: '1.0', id: 'old', method: 'ping' });
  const invalid = await server.nextUnmatched((m) => m.id === 'old');
  assert.equal(invalid.error.code, -32600);
});

test('stdout carries only JSON-RPC messages, and the server exits when stdin closes', { skip }, async () => {
  const s = startServer();
  const r = await s.request('tools/call', { name: 'lint', arguments: { cwd: APP } });
  assert.ok(r.result);
  const code = await s.close();
  assert.equal(code, 0);
  for (const line of s.raw) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});
