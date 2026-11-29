// Sticky pull request comment, on recorded runs: sample-app/.run/bench/<case>/result.json when it is
// on this machine, else the committed fixture of the same live run replayed (test/replay.mjs).
// GitHub is a fake fetch: no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { prCommentBody, prCommentErrorBody, upsertPrComment, prCommentAfterRun, markerFor, legTitle } from '../src/pr-comment.mjs';
import { impactLines } from '../src/impact.mjs';
import { loadFixture, replay } from './replay.mjs';

const SAMPLE = new URL('../../sample-app/', import.meta.url);

// Bench case name, and the committed fixture of the same fault.
function recorded(name, fixture = name) {
  const bench = new URL(`.run/bench/${name}/`, SAMPLE);
  if (existsSync(new URL('result.json', bench))) {
    return {
      result: JSON.parse(readFileSync(new URL('result.json', bench), 'utf8')),
      spec: JSON.parse(readFileSync(new URL('experiment.json', bench), 'utf8')),
    };
  }
  const fx = loadFixture(fixture);
  const { verdict, causes } = replay(fx);
  return { result: { passed: verdict.passed, rows: verdict.rows, causes, notes: [] }, spec: fx.spec };
}

const CTX = {
  leg: 'headcount-browser',
  repo: 'owner/headcount',
  sha: 'abc123',
  serverUrl: 'https://github.com',
  runId: '42',
  workingDirectory: 'sample-app',
};

function failCase() {
  const { result, spec } = recorded('paypal-only-event-name');
  result.impact = impactLines({ spec, passed: result.passed, rows: result.rows, weeklyTraffic: '4000' });
  const suggestion = { path: 'sample-app/public/app.mjs', line: 68, fix: { hash: 'h' } };
  return prCommentBody(result, { ...CTX, suggestions: { posted: [suggestion], skipped: [], notes: [] } });
}

function passCase() {
  const { result } = recorded('unchanged', 'clean-run');
  return prCommentBody(result, CTX);
}

const visible = (body) => body.split('<details>')[0];

test('fail: names the variant, the cause, the line on the head commit, impact, the fix and the run', () => {
  const body = failCase();
  assert.ok(body.startsWith(`${markerFor('headcount-browser')}\n### Headcount (browser): this pull request breaks the experiment`));
  assert.match(body, /\*\*Variation show-paypal is not counted: 0 of \d+ Checkout Completion conversions counted\.\*\*/);
  assert.match(body, /The event name does not match the metric exactly\. Metric expects checkout_completed, app sends checkoutCompleted in variation show-paypal\./);
  assert.ok(body.includes('[sample-app/public/app.mjs line 68](https://github.com/owner/headcount/blob/abc123/sample-app/public/app.mjs#L68)'));
  assert.match(body, /^At 4,000 users a week .* would leave about 200 show-paypal users a week/m);
  assert.ok(body.includes('One-click fix suggested on line 68 of `sample-app/public/app.mjs`.'));
  assert.match(body, /\| `show-paypal` \| \d+ \| \d+ \| \d+ \| \*\*0\*\* \|/);
  assert.ok(body.includes('[the Actions run](https://github.com/owner/headcount/actions/runs/42)'));
  assert.match(body, /<details><summary>All checks, causes and notes<\/summary>[\s\S]*fail: conversions \(Checkout Completion\), show-paypal[\s\S]*<\/details>/);
  assert.ok(visible(body).trim().split('\n').length <= 25, 'the visible part stays compact');
  assert.doesNotMatch(body, /[\u{1F300}-\u{1FAFF}✅❌⚠]/u, 'no emoji');
});

test('pass: every variant still counted, with the counts', () => {
  const body = passCase();
  assert.ok(body.includes('### Headcount (browser): pass'));
  assert.match(body, /\*\*Every variant still counted: (\d+ of \d+ test users in each|\d+ of \d+ test users in control, \d+ of \d+ in show-paypal)\.\*\*/);
  assert.doesNotMatch(body, /One-click fix|is not counted/);
  assert.ok(visible(body).trim().split('\n').length <= 25);
});

test('pass headline says "in each" when every variant got the same number', () => {
  const rows = ['control', 'show-paypal'].map((arm) => ({ id: 'exposures', arm, status: 'pass', expected: 15, counted: 15, text: '' }));
  assert.match(prCommentBody({ passed: true, rows, causes: [] }, CTX), /\*\*Every variant still counted: 15 of 15 test users in each\.\*\*/);
});

// A fake GitHub: issue comments for one pull request, recording every request.
function fakeGitHub({ comments = [], status = {} } = {}) {
  const calls = [];
  let nextId = 1000;
  const json = (code, data) => ({ ok: code < 300, status: code, json: async () => data, text: async () => JSON.stringify(data) });
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
    if (status[method]) return json(status[method], { message: 'Resource not accessible by integration' });
    if (method === 'GET') {
      const page = Number(new URL(url).searchParams.get('page'));
      return json(200, comments.slice((page - 1) * 100, page * 100));
    }
    if (method === 'POST') {
      const c = { id: nextId++, body: JSON.parse(init.body).body, user: { type: 'Bot' }, html_url: `https://github.com/c/${nextId}` };
      comments.push(c);
      return json(201, c);
    }
    if (method === 'PATCH') {
      const id = Number(url.split('/').pop());
      const c = comments.find((x) => x.id === id);
      c.body = JSON.parse(init.body).body;
      return json(200, c);
    }
    return json(404, {});
  };
  return { fetch, calls, comments };
}

const post = (gh, body, leg = 'headcount-browser') => upsertPrComment({ token: 't', repo: 'owner/headcount', pr: 7, body, leg, fetch: gh.fetch, apiUrl: 'https://api.test' });

test('first run posts, a fixed rerun edits the same comment to the pass version', async () => {
  const others = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, body: `someone else ${i}`, user: { type: 'User' } }));
  const gh = fakeGitHub({ comments: others });

  const first = await post(gh, failCase());
  assert.equal(first.action, 'created');
  assert.deepEqual(first.notes, []);
  assert.equal(gh.calls.filter((c) => c.method === 'GET').length, 2, 'listed both pages');
  assert.equal(gh.calls.at(-1).url, 'https://api.test/repos/owner/headcount/issues/7/comments');

  gh.calls.length = 0;
  const second = await post(gh, passCase());
  assert.equal(second.action, 'updated');
  const patch = gh.calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.url, 'https://api.test/repos/owner/headcount/issues/comments/1000');
  assert.ok(!gh.calls.some((c) => c.method === 'POST' || c.method === 'DELETE'));
  const ours = gh.comments.filter((c) => c.body.includes(markerFor('headcount-browser')));
  assert.equal(ours.length, 1);
  assert.match(ours[0].body, /### Headcount \(browser\): pass/);

  gh.calls.length = 0;
  assert.equal((await post(gh, passCase())).action, 'unchanged');
  assert.ok(!gh.calls.some((c) => c.method !== 'GET'), 'same body: no write');
});

test('each leg keeps its own comment', async () => {
  const gh = fakeGitHub();
  await post(gh, failCase(), 'headcount-browser');
  await post(gh, prCommentBody({ passed: true, rows: [], causes: [] }, { ...CTX, leg: 'headcount-checkout-api' }), 'headcount-checkout-api');
  assert.equal(gh.comments.length, 2);
  assert.match(gh.comments[1].body, /### Headcount \(checkout-api\): pass/);
  assert.equal(legTitle('headcount-checkout-api'), 'checkout-api');
});

test('403 on listing, posting or editing is a note, never a throw', async () => {
  for (const method of ['GET', 'POST']) {
    const out = await post(fakeGitHub({ status: { [method]: 403 } }), failCase());
    assert.equal(out.action, null);
    assert.equal(out.notes.length, 1);
    assert.match(out.notes[0], /answered 403: Resource not accessible by integration \(a fork pull request or a token without pull-requests: write\)/);
  }
  const gh = fakeGitHub({ comments: [{ id: 9, body: `${markerFor('headcount-browser')}\nold`, user: { type: 'Bot' } }], status: { PATCH: 403 } });
  const out = await post(gh, failCase());
  assert.equal(out.action, null);
  assert.match(out.notes[0], /not updated: GitHub answered 403/);
});

test('a network error is a note', async () => {
  const out = await upsertPrComment({ token: 't', repo: 'o/r', pr: 1, body: 'x', leg: 'a', fetch: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  assert.equal(out.action, null);
  assert.match(out.notes[0], /ENOTFOUND/);
});

test('no token or pull request: a note and no request', async () => {
  let called = false;
  const out = await upsertPrComment({ token: '', repo: 'o/r', pr: 1, body: 'x', leg: 'a', fetch: async () => { called = true; } });
  assert.equal(called, false);
  assert.match(out.notes[0], /pull_request events only/);
});

test('a run that could not reach a verdict replaces the comment with "could not run"', async () => {
  const gh = fakeGitHub();
  const { outcome, body } = await prCommentAfterRun(null, { error: 'Docker is not running', pr: 7, repo: 'owner/headcount', token: 't', leg: 'headcount-browser', fetch: gh.fetch });
  assert.equal(outcome.action, 'created');
  assert.match(body, /### Headcount \(browser\): could not run/);
  assert.match(body, /> Docker is not running/);
  assert.equal(prCommentErrorBody('x', { leg: 'default' }).includes('### Headcount: could not run'), true);
});
