// `headcount watch`: signature checks, audit-entry filtering, debounce, diff and proposal, the
// receiver over HTTP, and the whole loop against a replayed Flagsmith Admin API.
//
// fixtures/webhook/rollout-drift.json was recorded from a live run (sample-app/faults/webhook-demo.mjs)
// against a throwaway Flagsmith 2.295.2: the deliveries Flagsmith's organisation webhook sent after
// one rollout PATCH (10% -> 25%), and the Admin API answers the export reads before and after.
// test/record-webhook.mjs replaced timestamps and the environment key with synthetic values and
// re-signed each body with the fixture's (fake) secret; the live signatures were verified live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  signPayload,
  verifySignature,
  classifyEvent,
  Debouncer,
  unifiedDiff,
  buildProposal,
  writeProposal,
  prTitle,
  specChanges,
  openPullRequest,
  createReceiver,
  startWatch,
  rememberNames,
  editJsonText,
} from '../src/webhook.mjs';
import { diffSpecs } from '../src/export.mjs';

const fx = JSON.parse(readFileSync(new URL('./fixtures/webhook/rollout-drift.json', import.meta.url), 'utf8'));
const SECRET = fx.secret;
const committedText = fx.committed;
const committed = JSON.parse(committedText);
const signed = fx.deliveries.filter((d) => d.liveVerified);
const payloads = signed.map((d) => JSON.parse(d.body));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ctx = () =>
  rememberNames(
    {
      envKey: fx.ids.envKey,
      projectId: fx.ids.projectId,
      experimentId: fx.ids.experimentId,
      experimentNames: new Set(),
      featureId: fx.ids.featureId,
      featureNames: new Set(),
      metricIds: new Set(fx.ids.metricIds),
      metricNames: new Set(),
      segmentIds: new Set(fx.ids.segmentIds),
      segmentNames: new Set(),
    },
    committed,
  );

/** The live spec after the PATCH: what the export builds from the recorded "after" answers. */
const textAt = (pct) => committedText.replace('"rollout_percentage": 10,', `"rollout_percentage": ${pct},`);
const liveAfter = () => {
  const spec = structuredClone(committed);
  spec.experiment.rollout.rollout_percentage = 25;
  return spec;
};

// ---- signature ---------------------------------------------------------------------------------

test('a recorded delivery verifies with its secret', () => {
  assert.ok(signed.length >= 1, 'the fixture holds signed deliveries');
  for (const d of signed) assert.deepEqual(verifySignature(Buffer.from(d.body), d.signature, SECRET).ok, true);
});

test('signature: wrong secret, changed body, missing, malformed and empty secret are all refused', () => {
  const d = signed[0];
  assert.equal(verifySignature(Buffer.from(d.body), d.signature, 'another-secret').ok, false);
  assert.equal(verifySignature(Buffer.from(`${d.body} `), d.signature, SECRET).ok, false);
  const flipped = d.body.replace('"AUDIT_LOG_CREATED"', '"AUDIT_LOG_CREATEX"');
  assert.notEqual(flipped, d.body);
  assert.equal(verifySignature(Buffer.from(flipped), d.signature, SECRET).ok, false);
  assert.match(verifySignature(Buffer.from(d.body), undefined, SECRET).reason, /missing/);
  assert.match(verifySignature(Buffer.from(d.body), '', SECRET).reason, /missing/);
  assert.match(verifySignature(Buffer.from(d.body), 'sha256=abc', SECRET).reason, /malformed/);
  assert.match(verifySignature(Buffer.from(d.body), d.signature.slice(0, 63), SECRET).reason, /malformed/);
  assert.equal(verifySignature(Buffer.from(d.body), d.signature, '').ok, false);
  // Header case does not matter; the hex digest is compared as bytes.
  assert.equal(verifySignature(Buffer.from(d.body), d.signature.toUpperCase(), SECRET).ok, true);
  assert.equal(verifySignature(Buffer.from(d.body), [d.signature], SECRET).ok, true);
});

test('the signature is over the raw bytes, so re-serialised JSON does not verify', () => {
  const d = signed[0];
  const reserialised = JSON.stringify(JSON.parse(d.body));
  assert.notEqual(reserialised, d.body, 'Flagsmith sends Python json.dumps spacing');
  assert.equal(verifySignature(Buffer.from(reserialised), d.signature, SECRET).ok, false);
  assert.equal(signPayload(d.body, SECRET), d.signature);
});

// ---- filtering ---------------------------------------------------------------------------------

test('the recorded rollout entry is relevant and named a rollout change', () => {
  const verdicts = payloads.map((p) => classifyEvent(p, ctx()));
  const rollout = verdicts.find((v) => v.kind === 'rollout');
  assert.ok(rollout, `one delivery is the rollout entry: ${JSON.stringify(verdicts.map((v) => v.log))}`);
  assert.equal(rollout.relevant, true);
  assert.equal(rollout.type, 'EXPERIMENT');
  assert.match(rollout.log, /rollout set to 25/);
});

test('every recorded delivery is classified with a reason; non-audit event types are skipped', () => {
  for (const p of payloads) {
    const v = classifyEvent(p, ctx());
    assert.equal(typeof v.reason, 'string');
    if (p.event_type !== 'AUDIT_LOG_CREATED') assert.equal(v.relevant, false);
  }
});

test('entries about another experiment, environment, project, metric or segment are ignored', () => {
  const base = payloads.find((p) => classifyEvent(p, ctx()).kind === 'rollout');
  const variant = (fn) => {
    const p = structuredClone(base);
    fn(p.data);
    return classifyEvent(p, ctx());
  };
  assert.equal(variant((d) => { d.related_object_id = 999999; d.log = "Experiment 'Something else' rollout set to 25.0% of all identities"; }).relevant, false);
  assert.equal(variant((d) => { d.environment = { ...(d.environment ?? {}), api_key: 'SYNTHETIC-OTHER-ENV' }; }).reason, 'another environment');
  assert.equal(variant((d) => { d.project = { ...(d.project ?? {}), id: 424242 }; }).reason, 'another project');
  assert.equal(variant((d) => { d.related_object_type = 'METRIC'; d.related_object_id = 999999; d.log = "Metric 'Revenue' updated"; }).relevant, false);
  assert.equal(variant((d) => { d.related_object_type = 'METRIC'; d.related_object_id = 999999; d.log = "Metric 'Checkout Completion' updated"; }).kind, 'metric');
  assert.equal(variant((d) => { d.related_object_type = 'SEGMENT'; d.related_object_id = 999999; d.environment = null; d.log = 'Segment updated: Beta testers'; }).relevant, false);
  assert.equal(variant((d) => { d.related_object_type = 'SEGMENT'; d.related_object_id = 999999; d.environment = null; d.log = 'Segment updated: PayPal markets'; }).kind, 'segment');
  assert.equal(variant((d) => { d.related_object_type = 'FEATURE'; d.related_object_id = fx.ids.featureId; d.environment = null; d.log = 'Flag / Remote Config updated: paypal_button'; }).kind, 'variation');
  assert.equal(variant((d) => { d.related_object_type = 'FEATURE'; d.related_object_id = 999999; d.environment = null; d.log = 'Flag / Remote Config updated: dark_mode'; }).relevant, false);
  assert.equal(variant((d) => { d.related_object_type = 'ENVIRONMENT'; d.log = 'Environment updated: ci'; }).relevant, false);
  assert.equal(variant((d) => { d.log = "Experiment 'PayPal button at checkout' paused for environment ci"; }).kind, 'experiment');
  assert.equal(classifyEvent({ event_type: 'FLAG_UPDATED', data: {} }, ctx()).relevant, false);
  assert.equal(classifyEvent(null, ctx()).relevant, false);
});

// ---- debounce ----------------------------------------------------------------------------------

test('a burst of entries becomes one export', async () => {
  const batches = [];
  const d = new Debouncer({ waitMs: 40, maxWaitMs: 1000, run: async (b) => batches.push(b) });
  for (let i = 0; i < 6; i++) {
    d.push(i);
    await sleep(5);
  }
  await d.idle();
  assert.deepEqual(batches, [[0, 1, 2, 3, 4, 5]]);
  d.close();
});

test('a steady stream still exports by maxWait, and entries during a run form the next batch', async () => {
  const batches = [];
  let running = 0;
  let overlap = false;
  const d = new Debouncer({
    waitMs: 30,
    maxWaitMs: 80,
    run: async (b) => {
      running += 1;
      if (running > 1) overlap = true;
      batches.push(b);
      await sleep(60);
      running -= 1;
    },
  });
  const t0 = Date.now();
  for (let i = 0; i < 12; i++) {
    d.push(i);
    await sleep(15);
  }
  await d.idle();
  d.close();
  assert.equal(overlap, false, 'batches never overlap');
  assert.ok(batches.length >= 2, `the stream was cut by maxWait (${batches.length} batches)`);
  assert.deepEqual(batches.flat(), [...Array(12).keys()], 'every entry handled once, in order');
  assert.ok(Date.now() - t0 < 2000);
});

test('a failing export is reported and the debouncer keeps working', async () => {
  const errors = [];
  let calls = 0;
  const d = new Debouncer({
    waitMs: 10,
    run: async () => {
      calls += 1;
      if (calls === 1) throw new Error('Flagsmith answered 502');
    },
    onError: (e) => errors.push(e.message),
  });
  d.push('a');
  await d.idle();
  d.push('b');
  await d.idle();
  d.close();
  assert.deepEqual(errors, ['Flagsmith answered 502']);
  assert.equal(calls, 2);
});

// ---- diff and proposal -------------------------------------------------------------------------

/** Apply a unified diff produced by unifiedDiff() to a text (test helper, single file). */
function applyDiff(text, diff) {
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  const out = [];
  let pos = 0;
  const body = diff.split('\n').slice(2);
  for (let i = 0; i < body.length; i++) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@$/.exec(body[i]);
    if (!m) continue;
    const start = Number(m[2] === '0' ? Number(m[1]) : Number(m[1]) - 1);
    while (pos < start) out.push(lines[pos++]);
    for (i += 1; i < body.length && !body[i].startsWith('@@'); i++) {
      const l = body[i];
      if (l.startsWith('\\')) continue;
      if (l.startsWith(' ')) {
        assert.equal(lines[pos], l.slice(1));
        out.push(lines[pos++]);
      } else if (l.startsWith('-')) {
        assert.equal(lines[pos], l.slice(1));
        pos++;
      } else if (l.startsWith('+')) out.push(l.slice(1));
    }
    i -= 1;
  }
  while (pos < lines.length) out.push(lines[pos++]);
  return out.length ? `${out.join('\n')}\n` : '';
}

test('the diff of the recorded change is the one the live run wrote, and it applies', () => {
  const newText = buildProposal({ committedText, committed, live: liveAfter() }).newText;
  assert.equal(newText, textAt(25), 'only the changed value is rewritten; the file keeps its formatting');
  const diff = unifiedDiff(committedText, newText, { path: fx.expected.file });
  assert.equal((diff.match(/^[-+]\s/gm) ?? []).length, 2, 'a one-value change is a one-line diff');
  assert.equal(diff, fx.expected.diff);
  assert.match(diff, /^--- a\/\.headcount\/experiment\.json\n\+\+\+ b\/\.headcount\/experiment\.json\n@@ /);
  assert.match(diff, /^-\s+"rollout_percentage": 10,$/m);
  assert.match(diff, /^\+\s+"rollout_percentage": 25,$/m);
  assert.equal(applyDiff(committedText, diff), newText);
});

test('diff: equal texts give nothing; separate changes give separate hunks; a missing final newline is marked', () => {
  assert.equal(unifiedDiff('a\nb\n', 'a\nb\n'), '');
  const a = `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')}\n`;
  const b = a.replace('line 2\n', 'line two\n').replace('line 25\n', 'line twenty-five\n');
  const d = unifiedDiff(a, b, { path: 'x' });
  assert.equal((d.match(/^@@ /gm) ?? []).length, 2);
  assert.equal(applyDiff(a, d), b);
  const noEol = unifiedDiff('a\nb\n', 'a\nb', { path: 'x' });
  assert.match(noEol, /\+b\n\\ No newline at end of file\n$/);
  assert.equal(unifiedDiff('', 'x\n', { path: 'x' }), '--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+x\n');
});

test('the proposal names the change in its title, matching the live run', () => {
  const p = buildProposal({ committedText, committed, live: liveAfter(), events: [{ id: 1, type: 'EXPERIMENT', kind: 'rollout', log: "Experiment 'PayPal button at checkout' rollout set to 25.0% of segments [1] (any)" }] });
  assert.equal(p.title, 'Flagsmith: rollout_percentage 10 -> 25 on PayPal button at checkout');
  assert.equal(p.title, fx.expected.title);
  assert.match(p.branch, /^headcount\/flagsmith-drift-[0-9a-f]{12}$/);
  assert.match(p.body, /\| `rollout_percentage` \| `10` \| `25` \|/);
  assert.match(p.body, /Headcount runs on this pull request/);
  assert.doesNotMatch(p.body, /\d{4}-\d{2}-\d{2}/, 'no dates in the body');
  // Same change list as `export --check`.
  assert.deepEqual(specChanges(committed, liveAfter()).map((c) => `${c.path}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`), diffSpecs(committed, liveAfter()));
  assert.equal(buildProposal({ committedText, committed, live: committed }), null, 'no drift, no proposal');
});

test('the new file keeps the committed formatting and key order; added items and bad text fall back safely', () => {
  const live = liveAfter();
  live.experiment.rollout.split['show-paypal'] = 30;
  live.experiment.rollout.audience.segments = [];
  live.metrics.push({ name: 'Revenue', event: 'order_paid', aggregation: 'sum', direction: 'up', expected_direction: 'increase' });
  const reordered = JSON.parse(JSON.stringify(live, Object.keys(live).reverse()));
  const out = editJsonText(committedText, committed, { ...reordered, ...live });
  assert.deepEqual(JSON.parse(out), live);
  assert.match(out, /"split": \{ "show-paypal": 30 \},/, 'inline objects stay inline');
  assert.match(out, /"audience": \{ "match": "any", "segments": \[\] \}/);
  assert.match(out, /"value": \{ "type": "string", "value": "card-only" \}/, 'untouched lines are byte-identical');
  const d = unifiedDiff(committedText, out, { path: 'x' });
  assert.equal(applyDiff(committedText, d), out);
  // Key order in the live spec does not matter.
  const shuffled = Object.fromEntries(Object.entries(liveAfter()).reverse());
  assert.equal(editJsonText(committedText, committed, shuffled), textAt(25));
  // Not JSON: the export's own formatting.
  assert.equal(editJsonText('not json', committed, liveAfter()), `${JSON.stringify(liveAfter(), null, 2)}\n`);
});

test('titles: several changes and long values stay short', () => {
  assert.equal(prTitle([{ path: 'experiment.rollout.split.show-paypal', from: 50, to: 30 }, { path: 'experiment.rollout.rollout_percentage', from: 10, to: 25 }], 'X'), 'Flagsmith: split.show-paypal 50 -> 30 (+1 more) on X');
  assert.equal(prTitle([{ path: 'experiment.hypothesis', from: 'a'.repeat(60), to: 'b'.repeat(60) }], 'X'), 'Flagsmith: hypothesis changed on X');
  assert.equal(prTitle([{ path: 'metrics.0.event', from: 'checkout_completed', to: 'Checkout_Completed' }], 'X'), 'Flagsmith: metrics[0].event "checkout_completed" -> "Checkout_Completed" on X');
});

test('writing a proposal is idempotent and never writes a credential', () => {
  const out = mkdtempSync(join(tmpdir(), 'hc-watch-'));
  const p = buildProposal({ committedText, committed, live: liveAfter() });
  const first = writeProposal(p, out, { secrets: ['admin-key-value', SECRET] });
  assert.equal(first.status, 'written');
  for (const f of ['.headcount/experiment.json', 'change.diff', 'pr-title.txt', 'pr-body.md', 'proposal.json']) assert.ok(existsSync(join(first.dir, f)), f);
  assert.equal(readFileSync(join(first.dir, '.headcount/experiment.json'), 'utf8'), textAt(25));
  assert.equal(writeProposal(p, out).status, 'unchanged');
  assert.equal(readdirSync(out).length, 1);
  const leaky = { ...p, sha: 'feedfacefeed', branch: 'headcount/flagsmith-drift-feedfacefeed', body: `${p.body}\nkey admin-key-value` };
  assert.throws(() => writeProposal(leaky, out, { secrets: ['admin-key-value'] }), /credential/);
  assert.equal(existsSync(join(out, 'headcount--flagsmith-drift-feedfacefeed')), false);
});

test('--open-pr runs git in a separate worktree and gh pr create (fake exec; never run for real)', async () => {
  const out = mkdtempSync(join(tmpdir(), 'hc-watch-'));
  const p = buildProposal({ committedText, committed, live: liveAfter() });
  const { dir } = writeProposal(p, out);
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'git' && args.includes('worktree') && args.includes('add')) mkdirSync(args[args.length - 2], { recursive: true });
    if (cmd === 'gh' && args[1] === 'create') return { code: 0, output: 'https://github.example/o/r/pull/1\n' };
    return { code: 0, output: '' };
  };
  const r = await openPullRequest({ repoRoot: '/repo', proposal: p, proposalDir: dir, base: 'main', exec });
  assert.equal(r.status, 'opened');
  assert.equal(r.url, 'https://github.example/o/r/pull/1');
  const verbs = calls.map((c) => {
    const w = c.split(' ');
    return w[0] === 'gh' ? `gh ${w[1]} ${w[2]}` : `git ${w[3]}${w[3] === 'worktree' ? ` ${w[4]}` : ''}`;
  });
  assert.deepEqual(verbs, ['gh pr list', 'git fetch', 'git worktree add', 'git add', 'git commit', 'git push', 'gh pr create', 'git worktree remove']);
  assert.match(calls[0], /^gh pr list --head headcount\/flagsmith-drift-/);
  assert.match(calls[2], /worktree add -B headcount\/flagsmith-drift-\S+ \S+ origin\/main/);
  assert.match(calls.find((c) => c.startsWith('gh pr create')), /--base main --head headcount\/flagsmith-drift-\S+ --title Flagsmith: rollout_percentage 10 -> 25/);
  assert.match(calls.at(-1), /worktree remove --force/);

  const skip = await openPullRequest({ repoRoot: '/repo', proposal: p, proposalDir: dir, exec: async () => ({ code: 0, output: 'https://github.example/o/r/pull/1\n' }) });
  assert.equal(skip.status, 'exists', 'an open pull request for the same content is not opened twice');
});

test('--open-pr gives git a fresh empty worktree folder each time and removes it, even when the add fails', async () => {
  const out = mkdtempSync(join(tmpdir(), 'hc-watch-'));
  const p = buildProposal({ committedText, committed, live: liveAfter() });
  const { dir } = writeProposal(p, out);
  // What an interrupted run (or a faked one) used to leave at the old fixed path.
  const stale = join(tmpdir(), `headcount-pr-${p.sha}`);
  mkdirSync(join(stale, '.headcount'), { recursive: true });
  writeFileSync(join(stale, '.headcount', 'experiment.json'), '{}');
  const folders = [];
  const exec = (failAdd) => async (cmd, args) => {
    if (cmd === 'git' && args.includes('worktree') && args.includes('add')) {
      const path = args[args.length - 2];
      folders.push(path);
      if (!existsSync(path) || readdirSync(path).length) return { code: 128, output: `fatal: '${path}' already exists` };
      if (failAdd) return { code: 128, output: 'fatal: invalid reference: origin/main' };
    }
    if (cmd === 'gh' && args[1] === 'create') return { code: 0, output: 'https://github.example/o/r/pull/2\n' };
    return { code: 0, output: '' };
  };
  const r = await openPullRequest({ repoRoot: '/repo', proposal: p, proposalDir: dir, exec: exec(false) });
  assert.equal(r.status, 'opened');
  await assert.rejects(openPullRequest({ repoRoot: '/repo', proposal: p, proposalDir: dir, exec: exec(true) }), /worktree failed/);
  assert.equal(folders.length, 2);
  assert.notEqual(folders[0], stale);
  assert.notEqual(folders[0], folders[1], 'each attempt gets its own folder');
  for (const f of folders) assert.equal(existsSync(f), false, `${f} is removed afterwards`);
  rmSync(stale, { recursive: true, force: true });
});

// ---- receiver over HTTP ------------------------------------------------------------------------

const post = (url, body, headers = {}) => fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

test('receiver: 401 unsigned and badly signed, 202 relevant, 200 duplicate and ignored, 405, 404, healthz', async () => {
  const relevant = [];
  const server = createReceiver({ secret: SECRET, classify: (p) => classifyEvent(p, ctx()), onRelevant: (v) => relevant.push(v) });
  await new Promise((r) => server.listen(8336, '127.0.0.1', r));
  const url = 'http://127.0.0.1:8336/flagsmith/webhook';
  try {
    const rolloutDelivery = signed.find((d) => classifyEvent(JSON.parse(d.body), ctx()).kind === 'rollout');
    assert.equal((await post(url, rolloutDelivery.body)).status, 401);
    assert.equal((await post(url, rolloutDelivery.body, { 'x-flagsmith-signature': signPayload(rolloutDelivery.body, 'wrong') })).status, 401);
    assert.equal(relevant.length, 0, 'nothing unsigned reaches the export');
    const ok = await post(url, rolloutDelivery.body, { 'x-flagsmith-signature': rolloutDelivery.signature });
    assert.equal(ok.status, 202);
    assert.deepEqual(await ok.json(), { accepted: true, reason: 'rollout change on the watched experiment' });
    const again = await post(url, rolloutDelivery.body, { 'x-flagsmith-signature': rolloutDelivery.signature });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).reason, 'duplicate delivery');
    assert.equal(relevant.length, 1, 'a retried delivery is handled once');
    const other = JSON.stringify({ event_type: 'AUDIT_LOG_CREATED', data: { id: 777001, related_object_type: 'ENVIRONMENT', log: 'Environment updated: ci' } });
    assert.equal((await post(url, other, { 'x-flagsmith-signature': signPayload(other, SECRET) })).status, 200);
    const notJson = 'not json';
    assert.equal((await post(url, notJson, { 'x-flagsmith-signature': signPayload(notJson, SECRET) })).status, 400);
    assert.equal((await fetch(url)).status, 405);
    assert.equal((await post('http://127.0.0.1:8336/elsewhere', '{}')).status, 404);
    assert.equal((await fetch('http://127.0.0.1:8336/healthz')).status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---- the whole loop against the replayed Admin API ---------------------------------------------

function fakeFlagsmith(answers) {
  const state = { answers, calls: [] };
  const server = createServer((req, res) => {
    const path = req.url.replace(/^\/api\/v1/, '').split('?')[0];
    state.calls.push({ method: req.method, path, auth: req.headers.authorization });
    const body = state.answers[path];
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { detail: 'Not found.' }));
  });
  return { server, state };
}

test('watch: the recorded deliveries replayed in their live stages give the PR files the live run wrote', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'hc-watch-repo-'));
  mkdirSync(join(repo, '.headcount'));
  writeFileSync(join(repo, '.headcount', 'experiment.json'), committedText);
  const api = fakeFlagsmith(fx.admin.before);
  await new Promise((r) => api.server.listen(8337, '127.0.0.1', r));
  const logs = [];
  const w = await startWatch({
    api: 'http://127.0.0.1:8337',
    auth: { apiKey: 'fixture-admin-key-not-real' },
    environment: fx.ids.envKey,
    experiment: String(fx.ids.experimentId),
    file: join(repo, '.headcount', 'experiment.json'),
    repoRoot: repo,
    outDir: join(repo, '.headcount-watch'),
    secret: SECRET,
    port: 8338,
    debounceMs: 300,
    log: (kind, msg) => logs.push(`${kind} ${msg}`),
  });
  try {
    assert.equal(w.context.experimentId, fx.ids.experimentId);
    const stageOf = (d) => Number(/rollout set to (\d+)/.exec(JSON.parse(d.body).data?.log ?? '')?.[1] ?? NaN);
    const send = (d) => post(w.url, d.body, d.signature ? { 'x-flagsmith-signature': d.signature } : {});

    // Stage A, as live: the two refused probes, then the one entry for 10% -> 25%.
    api.state.answers = fx.admin.after;
    for (const d of fx.deliveries.filter((x) => !x.liveVerified || stageOf(x) === 25)) await send(d);
    const first = await Promise.race([w.proposals, sleep(5000).then(() => null)]);
    assert.ok(first, `a proposal was prepared: ${logs.join(' | ')}`);
    await w.debouncer.idle();
    assert.equal(w.debouncer.batches, 1);
    assert.equal(first.status, 'written');
    assert.equal(readFileSync(join(first.dir, 'pr-title.txt'), 'utf8').trim(), fx.expected.title);
    assert.equal(readFileSync(join(first.dir, 'change.diff'), 'utf8'), fx.expected.diff);
    assert.equal(readFileSync(join(first.dir, 'pr-body.md'), 'utf8'), fx.expected.body);
    assert.equal(readFileSync(join(repo, '.headcount', 'experiment.json'), 'utf8'), committedText, 'the committed file is never touched');
    assert.ok(logs.filter((l) => l.startsWith('reject')).length === 2, 'both unsigned probes refused');

    // Stage B, as live: three rollout entries back to back (30, 35, 40) become one export.
    api.state.answers = fx.admin.final;
    const burst = fx.deliveries.filter((x) => x.liveVerified && stageOf(x) > 25);
    assert.deepEqual(burst.map(stageOf), [30, 35, 40]);
    for (const d of burst) await send(d);
    await sleep(20);
    await w.debouncer.idle();
    assert.equal(w.debouncer.batches, 2, 'the burst of three entries became one export, as in the live run');
    const dirs = readdirSync(join(repo, '.headcount-watch'));
    assert.equal(dirs.length, 2);
    const second = join(repo, '.headcount-watch', dirs.find((d) => !first.dir.endsWith(d)));
    assert.equal(readFileSync(join(second, 'pr-title.txt'), 'utf8').trim(), fx.expectedBurst.title);
    assert.equal(readFileSync(join(second, 'change.diff'), 'utf8'), fx.expectedBurst.diff);
    assert.equal(readFileSync(join(second, 'pr-body.md'), 'utf8'), fx.expectedBurst.body);
    assert.equal((readFileSync(join(second, 'pr-body.md'), 'utf8').match(/^- audit #/gm) ?? []).length, 3);

    assert.ok(api.state.calls.every((c) => c.method === 'GET'), 'the watcher only reads from Flagsmith');
    assert.ok(api.state.calls.every((c) => c.auth === 'Api-Key fixture-admin-key-not-real'));
    for (const dir of [first.dir, second]) {
      for (const f of readdirSync(dir)) {
        if (f === '.headcount') continue;
        const text = readFileSync(join(dir, f), 'utf8');
        assert.doesNotMatch(text, /fixture-admin-key-not-real/);
        assert.ok(!text.includes(SECRET));
      }
    }

    // A redelivered entry is dropped; a new entry with the same live state writes nothing new.
    assert.equal((await send(burst[2])).status, 200);
    const unrelated = JSON.stringify({ event_type: 'AUDIT_LOG_CREATED', data: { id: 880001, related_object_type: 'EXPERIMENT', related_object_id: fx.ids.experimentId, log: "Experiment 'PayPal button at checkout' updated for environment ci", environment: null, project: null } });
    assert.equal((await post(w.url, unrelated, { 'x-flagsmith-signature': signPayload(unrelated, SECRET) })).status, 202);
    await sleep(20);
    await w.debouncer.idle();
    assert.equal(readdirSync(join(repo, '.headcount-watch')).length, 2, 'idempotent: same live state, no new proposal');
    assert.ok(logs.some((l) => l.startsWith('same already prepared')));

    // Flagsmith back at 10%: no drift, nothing prepared.
    api.state.answers = fx.admin.before;
    const revert = JSON.stringify({ event_type: 'AUDIT_LOG_CREATED', data: { id: 880002, related_object_type: 'EXPERIMENT', related_object_id: fx.ids.experimentId, log: "Experiment 'PayPal button at checkout' rollout set to 10.0% of all identities", environment: null, project: null } });
    await post(w.url, revert, { 'x-flagsmith-signature': signPayload(revert, SECRET) });
    await sleep(20);
    await w.debouncer.idle();
    assert.ok(logs.some((l) => l.startsWith('same no drift')));
  } finally {
    await w.close();
    await new Promise((r) => api.server.close(r));
  }
});

test('watch refuses to start without a webhook secret or an admin credential', async () => {
  const base = { api: 'http://127.0.0.1:1', environment: 'x', file: 'nope.json', repoRoot: '.', outDir: '.' };
  await assert.rejects(startWatch({ ...base, auth: { apiKey: 'k' } }), /webhook secret/);
  await assert.rejects(startWatch({ ...base, secret: 's' }), /admin credential/);
});

test('the fixture holds no timestamps and no real-looking keys', () => {
  const text = readFileSync(new URL('./fixtures/webhook/rollout-drift.json', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(text, /\d{2}:\d{2}:\d{2}/);
  assert.match(fx.ids.envKey, /^SYNTHETIC/);
});
