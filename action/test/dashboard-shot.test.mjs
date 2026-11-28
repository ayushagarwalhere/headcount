// Flagsmith's own results page: the parts that need no browser and no Flagsmith.
// URL building, Playwright resolution from the app under test, the skip paths (never a throw),
// the capture flow against a fake browser, the summary line and the report.html section.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dashboardUrls,
  resolvePlaywright,
  captureDashboard,
  dashboardSummaryLine,
  dashboardSection,
  embeddable,
  DATE_TEXT,
  RESULTS_FILE,
  LIST_FILE,
} from '../src/dashboard-shot.mjs';
import { markdownSummary } from '../src/report.mjs';
import { reportData, htmlReport } from '../src/report-html.mjs';
import { resultFromFixture } from '../report/render.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'hc-shot-'));
const LOGIN = { email: 'ci@headcount.invalid', password: 'x' };
const BASE = { baseUrl: 'http://127.0.0.1:8300/', projectId: 3, envKey: 'aBc 9', experimentId: 7 };

test('dashboard URLs: login, list and the experiment page, env key in the environment segment', () => {
  const u = dashboardUrls(BASE);
  assert.equal(u.login, 'http://127.0.0.1:8300/login');
  assert.equal(u.list, 'http://127.0.0.1:8300/project/3/environment/aBc%209/experiments');
  assert.equal(u.experiment, 'http://127.0.0.1:8300/project/3/environment/aBc%209/experiments/7');
});

test('Playwright is resolved from the app under test, and its absence is a reason, not a throw', async () => {
  const empty = tmp();
  try {
    writeFileSync(join(empty, 'package.json'), '{}');
    const r = await resolvePlaywright(empty);
    assert.equal(r.chromium, null);
    assert.match(r.reason, /not installed in the app under test/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
  const app = tmp();
  try {
    writeFileSync(join(app, 'package.json'), '{}');
    const pkg = join(app, 'node_modules', '@playwright', 'test');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', main: 'index.js' }));
    writeFileSync(join(pkg, 'index.js'), "exports.chromium = { fake: 'from the app' };");
    const r = await resolvePlaywright(app);
    assert.equal(r.from, '@playwright/test');
    assert.equal(r.chromium.fake, 'from the app');
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test('skip paths return a note and never throw', async () => {
  const out = tmp();
  try {
    const none = await captureDashboard({ cwd: out, outDir: out, login: LOGIN, ...BASE, resolve: async () => ({ chromium: null, reason: 'Playwright is not installed in the app under test' }) });
    assert.equal(none.status, 'skipped');
    assert.deepEqual(none.files, []);
    assert.match(none.note, /not captured: Playwright is not installed/);

    const noUser = await captureDashboard({ cwd: out, outDir: out, login: null, ...BASE });
    assert.equal(noUser.status, 'skipped');

    const noBrowser = await captureDashboard({ cwd: out, outDir: out, login: LOGIN, ...BASE, resolve: async () => ({ chromium: { launch: async () => { throw new Error("Executable doesn't exist\nmore"); } } }) });
    assert.equal(noBrowser.status, 'skipped');
    assert.match(noBrowser.note, /Chromium did not start \(Executable doesn't exist\)/);
    assert.match(noBrowser.note, /npx playwright install chromium/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

/** A fake Playwright browser that records what the capture did. */
function fakeChromium({ hang = false, listFails = false } = {}) {
  const calls = [];
  let closed = false;
  const waiter = (what) => ({ waitFor: async () => calls.push(['wait', what]) });
  const page = {
    url: '',
    setDefaultTimeout() {},
    goto: async (url) => {
      calls.push(['goto', url]);
      page.url = url;
      if (hang) await new Promise(() => {});
    },
    locator: (sel) => {
      const l = {
        first: () => l,
        fill: async (v) => calls.push(['fill', sel, v]),
        click: async () => calls.push(['click', sel]),
        waitFor: async () => {
          if (listFails && sel === 'table tbody tr') throw new Error('no rows');
          calls.push(['wait', sel]);
        },
      };
      return l;
    },
    waitForURL: async () => calls.push(['waitForURL']),
    getByRole: (role, o) => waiter(`${role}:${o.name}`),
    getByText: (re) => ({ masks: re }),
    waitForLoadState: async () => {},
    waitForFunction: async () => {},
    waitForTimeout: async () => {},
    screenshot: async (o) => {
      calls.push(['screenshot', o.path, o.mask.length]);
      writeFileSync(o.path, 'png');
    },
  };
  return {
    calls,
    closed: () => closed,
    chromium: {
      launch: async () => ({
        newContext: async () => ({ newPage: async () => page }),
        close: async () => {
          closed = true;
        },
      }),
    },
  };
}

test('capture logs in as the sign-up user, shoots the experiment page with date masks, then the list', async () => {
  const out = tmp();
  try {
    const fake = fakeChromium();
    const r = await captureDashboard({ cwd: out, outDir: out, login: LOGIN, ...BASE, resolve: async () => ({ chromium: fake.chromium }) });
    assert.equal(r.status, 'captured');
    assert.deepEqual(r.files, [RESULTS_FILE, LIST_FILE]);
    const gotos = fake.calls.filter((c) => c[0] === 'goto').map((c) => c[1]);
    assert.deepEqual(gotos, [dashboardUrls(BASE).login, dashboardUrls(BASE).experiment, dashboardUrls(BASE).list]);
    assert.ok(fake.calls.some((c) => c[0] === 'fill' && c[2] === LOGIN.email));
    assert.ok(fake.calls.some((c) => c[0] === 'click' && c[1] === '#login-btn'));
    const shots = fake.calls.filter((c) => c[0] === 'screenshot');
    assert.equal(shots[0][1], join(out, RESULTS_FILE));
    assert.ok(shots.every((s) => s[2] > 0), 'every shot masks dates');
    assert.ok(fake.closed());
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a list page that will not load still keeps the results shot', async () => {
  const out = tmp();
  try {
    const fake = fakeChromium({ listFails: true });
    const r = await captureDashboard({ cwd: out, outDir: out, login: LOGIN, ...BASE, resolve: async () => ({ chromium: fake.chromium }) });
    assert.equal(r.status, 'captured');
    assert.deepEqual(r.files, [RESULTS_FILE]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a dashboard that never loads is skipped after the timeout and the browser is closed', async () => {
  const out = tmp();
  try {
    const fake = fakeChromium({ hang: true });
    const r = await captureDashboard({ cwd: out, outDir: out, login: LOGIN, ...BASE, timeoutMs: 50, resolve: async () => ({ chromium: fake.chromium }) });
    assert.equal(r.status, 'skipped');
    assert.match(r.note, /timed out/);
    assert.ok(fake.closed());
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the date mask matches what the dashboard renders as dates and times, not counts', () => {
  // Built at test time so no calendar date is written into this file.
  const now = new Date();
  const dMmmYyyy = now.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const hhmm = now.toISOString().slice(11, 16);
  assert.match(`started ${dMmmYyyy}`, DATE_TEXT);
  assert.match(`As of ${dMmmYyyy}, ${hhmm} UTC`, DATE_TEXT);
  assert.match(now.toISOString().slice(0, 10), DATE_TEXT);
  for (const s of ['Running', '43 users enrolled', 'control (31 - 50%)', '0', '+12.5%', 'Chance to win 97%']) assert.doesNotMatch(s, DATE_TEXT);
});

test('summary line: names the artifact, or the run folder, or the skip note; nothing when turned off', () => {
  const ok = { status: 'captured', files: [RESULTS_FILE], note: null };
  assert.equal(
    dashboardSummaryLine(ok, { artifact: 'headcount-report-check-1' }),
    "**Flagsmith's own results page:** see the `flagsmith-results` screenshot in the `headcount-report-check-1` artifact.",
  );
  assert.match(dashboardSummaryLine(ok), /`flagsmith-results\.png` in this run's folder/);
  const skip = { status: 'skipped', files: [], note: "Flagsmith's dashboard was not captured: Playwright is not installed in the app under test." };
  assert.match(dashboardSummaryLine(skip), /^> Flagsmith's dashboard was not captured: .* The verdict does not depend on it\.$/);
  assert.equal(dashboardSummaryLine({ status: 'off', files: [] }), null);
  assert.equal(dashboardSummaryLine(undefined), null);
});

const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/paypal-only-event-name.json', import.meta.url), 'utf8'));

test('the job summary carries the line; a run without the field is unchanged', () => {
  const plain = resultFromFixture(fixture());
  assert.doesNotMatch(markdownSummary(plain), /own results page/);
  const r = { ...plain, dashboard: { status: 'captured', files: [RESULTS_FILE], note: null, artifact: 'headcount-report-check-1' } };
  const md = markdownSummary(r);
  assert.match(md, /see the `flagsmith-results` screenshot in the `headcount-report-check-1` artifact/);
  assert.ok(md.indexOf('own results page') < md.indexOf('**Run time:**'));
});

test('report.html embeds a small shot, links a large one, and shows the skip note', () => {
  const dir = tmp();
  try {
    const base = resultFromFixture(fixture());
    const captured = { ...base, dashboard: { status: 'captured', files: [RESULTS_FILE], note: null } };
    writeFileSync(join(dir, RESULTS_FILE), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const src = embeddable(dir);
    assert.match(src, /^data:image\/png;base64,/);
    const embedded = htmlReport(reportData(captured), { shotSrc: src });
    assert.match(embedded, /Flagsmith's own results page/);
    assert.match(embedded, /<img src="data:image\/png;base64,/);
    assert.equal(embeddable(dir, RESULTS_FILE, 2), null, 'over the cap: not embedded');
    const linked = htmlReport(reportData(captured));
    assert.match(linked, /<a href="flagsmith-results\.png">flagsmith-results\.png<\/a>/);
    assert.doesNotMatch(linked, /<img /);
    const skipped = htmlReport(reportData({ ...base, dashboard: { status: 'skipped', files: [], note: "Flagsmith's dashboard was not captured: Playwright is not installed in the app under test." } }));
    assert.match(skipped, /not captured: Playwright is not installed/);
    assert.doesNotMatch(htmlReport(reportData(base)), /own results page/);
    assert.equal(dashboardSection({ status: 'off', files: [] }), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
