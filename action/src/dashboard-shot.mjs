// Flagsmith's own results page, as a screenshot in the run's output folder.
//
// Every number in Headcount's summary comes from Flagsmith's API, but nobody sees Flagsmith.
// After the verdict, before teardown, this opens the throwaway instance's dashboard (the pinned
// image serves the frontend on the same port as the API), logs in as the run's own sign-up
// user, opens the experiment's page (header, recommendation, results scorecards, exposures)
// and saves it next to summary.md.
//
// Headcount has no runtime dependencies, so Playwright is resolved from the app under test (the
// working directory), where the tracer tests already need it. When it is not there, or a
// browser will not start, or the page will not load, the shot is skipped with a note. This
// module never throws into the run and never changes the verdict.
//
// Calendar dates on the page (the "started ..." fact, "As of ..." lines, chart axis labels) are
// masked with grey boxes before the shot is taken.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, statSync, readFileSync } from 'node:fs';

export const RESULTS_FILE = 'flagsmith-results.png';
export const LIST_FILE = 'flagsmith-experiments.png';
/** report.html embeds the shot as a data URI up to this size (raw PNG bytes); above it, a link. */
export const EMBED_MAX_BYTES = 450_000;

const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*';
/** Text the dashboard renders as a calendar date or clock time (moment 'D MMM YYYY', 'HH:mm'). */
export const DATE_TEXT = new RegExp(`\\b\\d{1,2}\\s+${MONTH}\\b|\\b${MONTH}\\s+\\d{1,2}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}:\\d{2}\\b`);

/** Dashboard URLs for the seeded experiment. The frontend's environment segment is the env key. */
export function dashboardUrls({ baseUrl, projectId, envKey, experimentId }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const env = `${base}/project/${encodeURIComponent(projectId)}/environment/${encodeURIComponent(envKey)}`;
  return {
    login: `${base}/login`,
    list: `${env}/experiments`,
    experiment: `${env}/experiments/${encodeURIComponent(experimentId)}`,
  };
}

/**
 * Find Playwright in the app under test: `playwright`, then `@playwright/test`, then
 * `playwright-core`. Returns { chromium, from } or { chromium: null, reason }.
 */
export async function resolvePlaywright(cwd, { importer = (u) => import(u) } = {}) {
  const req = createRequire(join(cwd, 'package.json'));
  const tried = [];
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    let file;
    try {
      file = req.resolve(name);
    } catch {
      tried.push(name);
      continue;
    }
    try {
      const mod = await importer(pathToFileURL(file).href);
      const chromium = mod.chromium ?? mod.default?.chromium;
      if (chromium) return { chromium, from: name };
    } catch {
      tried.push(name);
    }
  }
  return { chromium: null, reason: `Playwright is not installed in the app under test (looked for ${tried.join(', ')} from ${cwd})` };
}

const skipped = (note, extra = {}) => ({ status: 'skipped', files: [], note, ...extra });

/**
 * opts: { cwd, outDir, baseUrl, login: { email, password }, projectId, envKey, experimentId,
 *         timeoutMs, log, resolve }   (resolve: test hook replacing resolvePlaywright)
 * Returns { status: 'captured' | 'skipped', files: [file names in outDir], note, ms }.
 */
export async function captureDashboard(opts) {
  const started = Date.now();
  const { cwd, outDir, login, timeoutMs = 90_000, log } = opts;
  const done = (r) => ({ ...r, ms: Date.now() - started });
  if (!login?.email || !login?.password) return done(skipped("Flagsmith's dashboard was not captured: the run has no sign-up user to log in with."));
  const pw = await (opts.resolve ?? resolvePlaywright)(cwd);
  if (!pw?.chromium) return done(skipped(`Flagsmith's dashboard was not captured: ${pw?.reason ?? 'Playwright is not available'}.`));
  const urls = dashboardUrls(opts);
  let browser = null;
  let timer = null;
  const work = async () => {
    try {
      browser = await pw.chromium.launch({ headless: true });
    } catch (err) {
      return skipped(`Flagsmith's dashboard was not captured: Playwright's Chromium did not start (${firstLine(err)}). \`npx playwright install chromium\` in the app installs it.`);
    }
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'en-GB', timezoneId: 'UTC' });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    log?.detail("opening Flagsmith's dashboard as the run's sign-up user");
    await page.goto(urls.login, { waitUntil: 'domcontentloaded' });
    await page.locator('[name="email"]').first().fill(login.email);
    await page.locator('[name="password"]').first().fill(login.password);
    await page.locator('#login-btn').click();
    await page.waitForURL((u) => !/\/login\/?$/.test(u.pathname), { timeout: 30_000 });

    const files = [];
    // The experiment's own page: status, recommendation, configuration, results, exposures.
    await page.goto(urls.experiment, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Results', exact: true }).waitFor({ state: 'visible' });
    await settle(page);
    await page.screenshot({ path: join(outDir, RESULTS_FILE), fullPage: true, animations: 'disabled', mask: dateMasks(page), maskColor: '#9A9A9A' });
    files.push(RESULTS_FILE);

    // The experiments list: the same experiment as one row with its status. Best effort.
    try {
      await page.goto(urls.list, { waitUntil: 'domcontentloaded' });
      await page.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 15_000 });
      await settle(page);
      await page.screenshot({ path: join(outDir, LIST_FILE), fullPage: false, animations: 'disabled', mask: dateMasks(page), maskColor: '#9A9A9A' });
      files.push(LIST_FILE);
    } catch {
      // the results page is the one that matters
    }
    return { status: 'captured', files, note: null };
  };
  try {
    const r = await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      }),
    ]);
    return done(r);
  } catch (err) {
    return done(skipped(`Flagsmith's dashboard was not captured: ${firstLine(err)}.`));
  } finally {
    clearTimeout(timer);
    if (browser) await browser.close().catch(() => {});
  }
}

function firstLine(err) {
  return String(err?.message ?? err).split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Wait for spinners to go and charts to draw. */
async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  await page.waitForFunction(() => !document.querySelector('.loader, .spinner-border'), null, { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(800);
}

function dateMasks(page) {
  return [page.getByText(DATE_TEXT)];
}

// ---- reporting -------------------------------------------------------------

const captured = (d) => d?.status === 'captured' && d.files?.includes(RESULTS_FILE);

/**
 * One Markdown line for the job summary / summary.md, or null when the shot was turned off.
 * artifact: the name of the artifact that carries the PNG (the Action passes it).
 */
export function dashboardSummaryLine(dashboard, { artifact } = {}) {
  if (!dashboard || dashboard.status === 'off') return null;
  if (captured(dashboard)) {
    return artifact
      ? `**Flagsmith's own results page:** see the \`flagsmith-results\` screenshot in the \`${artifact}\` artifact.`
      : `**Flagsmith's own results page:** \`${RESULTS_FILE}\` in this run's folder, next to this summary.`;
  }
  return `> ${String(dashboard.note ?? "Flagsmith's dashboard was not captured.").replace(/\n/g, ' ')} The verdict does not depend on it.`;
}

const escHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** The PNG as a data URI when it is small enough to embed, else null (the page links it). */
export function embeddable(dir, file = RESULTS_FILE, max = EMBED_MAX_BYTES) {
  const p = join(dir, file);
  if (!existsSync(p) || statSync(p).size > max) return null;
  return `data:image/png;base64,${readFileSync(p).toString('base64')}`;
}

/** report.html section. dashboard: { status, files, note }; src: data URI or null. */
export function dashboardSection(dashboard, { src = null } = {}) {
  if (!dashboard || dashboard.status === 'off') return '';
  const head = '<h2 id="h-flagsmith-page" class="caps-h">Flagsmith\'s own results page</h2>';
  if (!captured(dashboard)) {
    return `<section class="sect" aria-labelledby="h-flagsmith-page">${head}<p class="quiet">${escHtml(dashboard.note ?? "Flagsmith's dashboard was not captured.")} The verdict does not depend on it.</p></section>`;
  }
  const alt = "Screenshot of the throwaway Flagsmith instance's dashboard: this experiment's page with its status, results scorecard and exposures, as Flagsmith itself renders them. Dates are masked.";
  const fig = src
    ? `<figure style="margin:0"><a href="${RESULTS_FILE}"><img src="${src}" alt="${escHtml(alt)}" style="display:block;max-width:100%;height:auto;border:1px solid currentColor"></a></figure>`
    : `<p><a href="${RESULTS_FILE}">${RESULTS_FILE}</a> (beside this page in the run folder).</p>`;
  const more = dashboard.files.includes(LIST_FILE) ? ` The experiments list is in <a href="${LIST_FILE}">${LIST_FILE}</a>.` : '';
  return `<section class="sect" aria-labelledby="h-flagsmith-page">${head}
  <p class="quiet">The same instance, seen through Flagsmith's dashboard as the run's sign-up user, before teardown. Grey boxes mask dates.${more}</p>
  ${fig}
</section>`;
}
