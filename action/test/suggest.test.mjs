// One-click fix suggestions, on the sample app's real fault patches (sample-app/faults/*.patch)
// and the causes from their recorded runs: sample-app/.run/bench/<case>/result.json when it is on
// this machine, else the committed fixture of the same live run replayed (test/replay.mjs).
// GitHub is a fake fetch: no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { parseUnifiedDiff } from '../src/diff.mjs';
import { buildSuggestions, postSuggestions, suggestionsMarkdown, repoPath } from '../src/suggest.mjs';
import { loadFixture, replay } from './replay.mjs';

const SAMPLE = new URL('../../sample-app/', import.meta.url);

function patch(name) {
  return parseUnifiedDiff(readFileSync(new URL(`faults/${name}.patch`, SAMPLE), 'utf8'));
}

function recorded(name) {
  const bench = new URL(`.run/bench/${name}/`, SAMPLE);
  if (existsSync(new URL('result.json', bench))) {
    const result = JSON.parse(readFileSync(new URL('result.json', bench), 'utf8'));
    const spec = JSON.parse(readFileSync(new URL('experiment.json', bench), 'utf8'));
    return { result, spec };
  }
  const fx = loadFixture(name);
  const { verdict, causes } = replay(fx);
  return { result: { passed: verdict.passed, causes }, spec: fx.spec };
}

function suggestionsFor(name, workingDirectory = 'sample-app') {
  const { result, spec } = recorded(name);
  return buildSuggestions(result, patch(name), { workingDirectory, spec });
}

test('paypal-only-event-name: the PayPal branch gets the metric event name', () => {
  const s = suggestionsFor('paypal-only-event-name');
  assert.equal(s.length, 1);
  assert.equal(s[0].path, 'sample-app/public/app.mjs');
  assert.equal(s[0].line, 68);
  assert.equal(s[0].fix.old, "  flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : CONVERSION_EVENT);");
  assert.equal(s[0].fix.new, "  flagsmith.trackEvent(method === 'paypal' ? 'checkout_completed' : CONVERSION_EVENT);");
  assert.match(s[0].body, /```suggestion\n {2}flagsmith\.trackEvent\(method === 'paypal' \? 'checkout_completed' : CONVERSION_EVENT\);\n```/);
  assert.match(s[0].body, /<!-- headcount-suggestion:[0-9a-f]{16} -->$/);
});

test('event-name-case: the constant gets the exact event name', () => {
  const s = suggestionsFor('event-name-case');
  assert.equal(s.length, 1);
  assert.equal(s[0].path, 'sample-app/public/lib/store.mjs');
  assert.equal(s[0].line, 5);
  assert.equal(s[0].fix.new, "export const CONVERSION_EVENT = 'checkout_completed';");
});

test('a renamed trait key gets the key the audience segment reads', () => {
  const s = suggestionsFor('rename-country-trait');
  assert.equal(s.length, 1);
  assert.equal(s[0].path, 'sample-app/public/lib/store.mjs');
  assert.equal(s[0].line, 46);
  assert.equal(s[0].fix.new, '  return { country: shopper.country };');
});

test('a timestamp in seconds becomes milliseconds', () => {
  const s = suggestionsFor('server-side-conversion-seconds');
  assert.equal(s.length, 1);
  assert.equal(s[0].path, 'sample-app/server.mjs');
  assert.equal(s[0].line, 43);
  assert.equal(s[0].fix.new, "      events: [{ event: 'checkout_completed', identifier, timestamp: Date.now() }],");
});

test('no suggestion where the fix is not one mechanical line edit', () => {
  for (const name of ['drop-explicit-flush', 'identify-at-checkout', 'logout-before-conversion', 'receipt-image-on-event', 'variation-without-key']) {
    const { result } = recorded(name);
    assert.ok(result.causes.length, `${name} has a cause`);
    assert.deepEqual(suggestionsFor(name), [], name);
  }
});

test('an event name in a JSON config is fixed in place', () => {
  const diff = parseUnifiedDiff(readFileSync(new URL('faults/server-event-names-from-config.patch', SAMPLE), 'utf8'));
  const result = {
    causes: [
      {
        id: 'event-name',
        because: 'Metric expects checkout_completed, app sends checkout.completed.',
        location: { file: 'service/events.json', line: 3, text: '"completed": "checkout.completed"', kind: 'add' },
      },
    ],
  };
  const s = buildSuggestions(result, diff, { workingDirectory: 'sample-app' });
  assert.equal(s.length, 1);
  assert.equal(s[0].fix.new, '    "completed": "checkout_completed"');
});

const SPEC = recorded('rename-country-trait').spec;

test('a trait literal in the wrong case gets the segment value; a computed value gets nothing', () => {
  const diff = parseUnifiedDiff(
    'diff --git a/a.mjs b/a.mjs\n--- a/a.mjs\n+++ b/a.mjs\n@@ -1,0 +2,2 @@\n+    await flagsmith.identify(id, { country: \'gb\' });\n+    await flagsmith.identify(id, { country: code.toLowerCase() });\n',
  );
  const cause = (line) => ({
    id: 'outside-rollout',
    because: '39 tracers were served paypal_button but not enrolled.',
    location: { file: 'a.mjs', line, text: diff[line - 2].text.trim(), kind: 'add' },
  });
  const s = buildSuggestions({ causes: [cause(2), cause(3)] }, diff, { spec: SPEC });
  assert.equal(s.length, 1);
  assert.equal(s[0].line, 2);
  assert.equal(s[0].fix.new, "    await flagsmith.identify(id, { country: 'GB' });");
  // Without the segment values there is nothing to check the literal against.
  assert.deepEqual(buildSuggestions({ causes: [cause(2)] }, diff, {}), []);
});

test('a cause on a removed line, a test file or an ambiguous line gets nothing', () => {
  const diff = parseUnifiedDiff(
    "diff --git a/tests/x.test.mjs b/tests/x.test.mjs\n--- a/tests/x.test.mjs\n+++ b/tests/x.test.mjs\n@@ -1,0 +1,1 @@\n+track('checkoutCompleted');\ndiff --git a/b.mjs b/b.mjs\n--- a/b.mjs\n+++ b/b.mjs\n@@ -1,0 +1,1 @@\n+a('checkoutCompleted', 'checkoutCompleted');\n",
  );
  const because = 'Metric expects checkout_completed, app sends checkoutCompleted.';
  const causes = [
    { id: 'event-name', because, location: { file: 'tests/x.test.mjs', line: 1, kind: 'add', text: "track('checkoutCompleted');" } },
    { id: 'event-name', because, location: { file: 'b.mjs', line: 1, kind: 'add', text: "a('checkoutCompleted', 'checkoutCompleted');" } },
    { id: 'event-name', because, location: { file: 'b.mjs', line: 1, kind: 'del', text: "a('checkoutCompleted', 'checkoutCompleted');" } },
  ];
  assert.deepEqual(buildSuggestions({ causes }, diff), []);
});

test('paths are prefixed with the working directory once', () => {
  assert.equal(repoPath('public/app.mjs', 'sample-app'), 'sample-app/public/app.mjs');
  assert.equal(repoPath('sample-app/public/app.mjs', 'sample-app'), 'sample-app/public/app.mjs');
  assert.equal(repoPath('public/app.mjs', './sample-app/'), 'sample-app/public/app.mjs');
  assert.equal(repoPath('public/app.mjs', '.'), 'public/app.mjs');
  assert.equal(repoPath('public/app.mjs', undefined), 'public/app.mjs');
  assert.equal(suggestionsFor('paypal-only-event-name', '.')[0].path, 'public/app.mjs');
});

// ---- posting ----------------------------------------------------------------

const HEAD = 'abc123';
const APP = readFileSync(new URL('public/app.mjs', SAMPLE), 'utf8').split(/\r?\n/);

function fakeGitHub({ existing = [], post = 201, list = 200, headLines } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (/\/contents\//.test(url)) {
      const lines = headLines ?? [];
      return { ok: true, status: 200, text: async () => lines.join('\n'), json: async () => ({}) };
    }
    if (init.method === 'POST') return json(post, post < 300 ? { id: 1 } : { message: post === 403 ? 'Resource not accessible by integration' : 'Validation Failed' });
    if (list !== 200) return json(list, { message: 'Not Found' });
    return json(200, existing);
  };
  return { fetch, calls };
}

function paypalSuggestion() {
  return suggestionsFor('paypal-only-event-name');
}

// The patched head file: line 68 reads as the PR left it.
function headLinesFor(s) {
  const lines = [...APP];
  lines[s.line - 1] = s.fix.old;
  return lines;
}

test('posts one review comment on the head commit, right side, repo-relative path', async () => {
  const suggestions = paypalSuggestion();
  const gh = fakeGitHub({ headLines: headLinesFor(suggestions[0]) });
  const out = await postSuggestions({ token: 't', repo: 'o/r', pr: 7, commitId: HEAD, suggestions, fetch: gh.fetch, apiUrl: 'https://api.example' });
  assert.equal(out.posted.length, 1);
  assert.deepEqual(out.notes, []);
  const post = gh.calls.find((c) => c.method === 'POST');
  assert.equal(post.url, 'https://api.example/repos/o/r/pulls/7/comments');
  assert.deepEqual(post.body, { body: suggestions[0].body, commit_id: HEAD, path: 'sample-app/public/app.mjs', line: 68, side: 'RIGHT' });
  assert.equal(post.headers.authorization, 'Bearer t');
  assert.ok(gh.calls[0].url.startsWith('https://api.example/repos/o/r/pulls/7/comments?'), 'lists existing comments first');
  assert.ok(gh.calls.some((c) => c.url.includes(`/contents/sample-app/public/app.mjs?ref=${HEAD}`)));
});

test('a rerun does not post the same suggestion twice', async () => {
  const suggestions = paypalSuggestion();
  const gh = fakeGitHub({ existing: [{ body: suggestions[0].body }, { body: 'unrelated' }], headLines: headLinesFor(suggestions[0]) });
  const out = await postSuggestions({ token: 't', repo: 'o/r', pr: 7, commitId: HEAD, suggestions, fetch: gh.fetch });
  assert.equal(out.posted.length, 0);
  assert.equal(out.skipped[0].why, 'already posted');
  assert.ok(!gh.calls.some((c) => c.method === 'POST'));
  assert.match(suggestionsMarkdown(suggestions, out), /already on the pull request/);
});

test('403 and 422 become notes, never errors', async () => {
  for (const status of [403, 422]) {
    const suggestions = paypalSuggestion();
    const gh = fakeGitHub({ post: status, headLines: headLinesFor(suggestions[0]) });
    const out = await postSuggestions({ token: 't', repo: 'o/r', pr: 7, commitId: HEAD, suggestions, fetch: gh.fetch });
    assert.equal(out.posted.length, 0);
    assert.equal(out.notes.length, 1);
    assert.match(out.notes[0], new RegExp(`answered ${status}`));
    const md = suggestionsMarkdown(suggestions, out);
    assert.match(md, /### Suggested fix/);
    assert.match(md, /- {3}flagsmith\.trackEvent\(method === 'paypal' \? 'checkoutCompleted'/);
    assert.match(md, /\+ {3}flagsmith\.trackEvent\(method === 'paypal' \? 'checkout_completed'/);
  }
  // A read-only token cannot even list comments (fork pull request).
  const gh = fakeGitHub({ list: 404 });
  const out = await postSuggestions({ token: 't', repo: 'o/r', pr: 7, commitId: HEAD, suggestions: paypalSuggestion(), fetch: gh.fetch });
  assert.equal(out.posted.length, 0);
  assert.match(out.notes[0], /404/);
  // A fetch that throws is a note too.
  const broken = await postSuggestions({ token: 't', repo: 'o/r', pr: 7, commitId: HEAD, suggestions: paypalSuggestion(), fetch: async () => { throw new Error('offline'); } });
  assert.match(broken.notes[0], /offline/);
});

test('a line that reads differently on the head commit is not posted', async () => {
  const suggestions = paypalSuggestion();
  const gh = fakeGitHub({ headLines: APP });
  const out = await postSuggestions({ token: 't', repo: 'o/r', pr: 7, commitId: HEAD, suggestions, fetch: gh.fetch });
  assert.equal(out.posted.length, 0);
  assert.equal(out.skipped[0].why, 'line differs on the head commit');
  assert.ok(!gh.calls.some((c) => c.method === 'POST'));
});

test('without a pull request nothing is posted and the summary still shows the fix', async () => {
  const suggestions = paypalSuggestion();
  const out = await postSuggestions({ token: '', repo: 'o/r', pr: '', commitId: '', suggestions, fetch: () => assert.fail('no request') });
  assert.equal(out.posted.length, 0);
  assert.match(out.notes[0], /pull_request events only/);
  assert.match(suggestionsMarkdown(suggestions), /`sample-app\/public\/app\.mjs:68`/);
});
