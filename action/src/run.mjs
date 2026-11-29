// `headcount run`: the full check. Local mode and the GitHub Action both call this.
//
//   boot     pinned open-source Flagsmith in docker compose, wait for health
//   seed     recreate the committed experiment through the Admin API and start it
//   drive    run the app's tests as tracer identities, through a recording proxy
//   settle   wait for the app's event batches to stop
//   refresh  Flagsmith's exposures refresh and results refresh, then read both
//   judge    the four assertions, the cause finder, the reports
//   teardown always

import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HeadcountError, createLog, c, formatDuration } from './ui.mjs';
import { bootFlagsmith } from './boot.mjs';
import { seedExperiment } from './seed.mjs';
import { startRecordingProxy, tracerFacts, otherExposures, failedLookupCount } from './proxy.mjs';
import { tracersNeeded, armShares, readJournal, buildSent, armCounts, conversionCounts, runTestCommand, settleEvents } from './driver.mjs';

export const DEFAULT_MIN_PER_ARM = 15;
import { runHttpJourneys, loadJourney, startService } from './http-driver.mjs';
import { judge, SRM_TRACER_FLOOR } from './verdict.mjs';
import { findCauses } from './causes.mjs';
import { loadDiff } from './diff.mjs';
import { terminalReport, markdownSummary, annotations } from './report.mjs';
import { validateSpec } from './spec.mjs';
import { captureDashboard } from './dashboard-shot.mjs';
import { impactFor } from './impact.mjs';
import { writeBadge } from './badge.mjs';
import { flagsmithState } from './flagsmith-state.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function gitTopLevel(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** Refresh once (Flagsmith throttles refreshes to one per 5 minutes) and wait for the payload. */
async function refreshAndRead(fs, envKey, id, { timeoutMs = 240_000, log }) {
  await fs.refreshExposures(envKey, id);
  await fs.refreshResults(envKey, id);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [e, r] = await Promise.all([fs.exposures(envKey, id), fs.results(envKey, id)]);
    const done = (x) => x && x.as_of && x.refresh_requested_at && Date.parse(x.as_of) >= Date.parse(x.refresh_requested_at);
    const failed = (x) => x && x.last_error_at && (!x.as_of || Date.parse(x.last_error_at) >= Date.parse(x.as_of));
    if (failed(e?.exposures) || failed(r?.results)) {
      throw new HeadcountError('Flagsmith recorded an error computing exposures or results.', 'Run with --keep and read `docker compose -p headcount logs flagsmith`.');
    }
    if (done(e?.exposures) && done(r?.results)) return { exposures: e.exposures, results: r.results };
    if (Date.now() > deadline) throw new HeadcountError('Flagsmith did not finish computing results in time.');
    log?.detail('waiting for Flagsmith to compute exposures and results');
    await sleep(1000);
  }
}

async function inspectInstance(seeded, spec) {
  const fs = seeded.client;
  const out = { eventNames: null, variations: [], segments: [] };
  try {
    const names = await fs.warehouseEventNames(seeded.envKey, seeded.warehouseId);
    out.eventNames = names.events;
  } catch {
    // listing names is best effort; the proxy record is the fallback
  }
  try {
    const opts = await fs.listMvOptions(seeded.projectId, seeded.featureId);
    const list = Array.isArray(opts) ? opts : opts.results ?? [];
    out.variations = list.map((o) => ({ key: o.key, value: o.string_value ?? o.integer_value ?? o.boolean_value }));
  } catch {
    // ignore
  }
  try {
    const segs = await fs.listSegments(seeded.projectId);
    const list = Array.isArray(segs) ? segs : segs.results ?? [];
    const audience = new Set(spec.experiment.rollout.audience?.segments ?? []);
    out.segments = list.filter((s) => audience.has(s.name)).map((s) => ({ name: s.name, rules: s.rules }));
  } catch {
    // ignore
  }
  return out;
}

export async function run(opts) {
  const started = Date.now();
  const log = createLog({ quiet: opts.quiet, start: started });
  const cwd = resolve(opts.cwd ?? process.cwd());
  const experimentFile = resolve(cwd, opts.experiment ?? '.headcount/experiment.json');
  if (!existsSync(experimentFile)) {
    throw new HeadcountError(`No experiment file at ${experimentFile}.`, 'Run `headcount export` once to write it, or pass --experiment.');
  }
  const spec = validateSpec(JSON.parse(readFileSync(experimentFile, 'utf8')), experimentFile);
  const runId = opts.runId ?? randomBytes(3).toString('hex');
  const outDir = resolve(opts.outDir ?? join(process.env.RUNNER_TEMP ?? join(cwd, '.run'), 'headcount', runId));
  mkdirSync(outDir, { recursive: true });
  const paths = {
    journal: join(outDir, 'journal.jsonl'),
    testLog: join(outDir, 'tests.log'),
    records: join(outDir, 'proxy-records.json'),
    flagsmith: join(outDir, 'flagsmith-responses.json'),
    result: join(outDir, 'result.json'),
    summary: join(outDir, 'summary.md'),
  };
  rmSync(paths.journal, { force: true });
  const timing = {};
  const notes = [];
  const tracerPrefix = `hc-${runId}-`;
  let stack = null;
  let proxy = null;
  let stopService = async () => {};
  let onSignal = null;

  log.step(`${c.bold('Headcount')} run ${runId}: ${spec.experiment.name} (${spec.feature.name})`);
  try {
    // ---- boot ----
    let t = Date.now();
    if (opts.flagsmithUrl) {
      throw new HeadcountError('--flagsmith-url is not supported: Headcount always checks against a fresh throwaway instance.');
    }
    log.step(`booting open-source Flagsmith on port ${opts.port ?? 8300}`);
    // `headcount mutate` passes one booted stack for all its runs (src/mutate.mjs); it tears it down.
    stack = opts.stack ?? await bootFlagsmith({
      port: opts.port ?? 8300,
      project: opts.project ?? 'headcount',
      image: opts.image,
      preMigrated: opts.preMigrated ?? 'auto',
      taskMode: opts.taskMode ?? 'sync',
      patches: opts.flagsmithPatches,
      log,
    });
    timing.boot = Date.now() - t;
    log.detail(`Flagsmith ${stack.version} healthy in ${formatDuration(timing.boot)}`);
    const srmPatched = Boolean(stack.patches?.includes('srm'));
    if (srmPatched) {
      notes.push(
        `Flagsmith ${stack.version} ran with the srm patch (one file mounted over the pinned image, draft fix for upstream Flagsmith/flagsmith#9128), so the sample-ratio row is a check whenever Flagsmith returns a number.`,
      );
    }
    // Ctrl-C or a cancelled job: remove the stack once, then exit, instead of leaving it running.
    onSignal = async () => {
      log.warn('interrupted: tearing down the throwaway Flagsmith');
      await stopService().catch(() => {});
      if (proxy) await proxy.close().catch(() => {});
      if (!opts.keep) await stack.down().catch(() => {});
      process.exit(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    // ---- seed ----
    t = Date.now();
    log.step('recreating the experiment from the committed export');
    const seeded = await seedExperiment(stack.url, spec, { keepRollout: opts.keepRollout, log, email: opts.seedEmail });
    timing.seed = Date.now() - t;
    if (!opts.keepRollout && Number(spec.experiment.rollout.rollout_percentage) !== seeded.rolloutPercentage) {
      notes.push(
        `Rollout raised from ${spec.experiment.rollout.rollout_percentage}% to ${seeded.rolloutPercentage}% on the throwaway instance so every tracer is enrolled; the split and the audience are unchanged.`,
      );
    }

    // ---- drive ----
    t = Date.now();
    proxy = await startRecordingProxy({ target: stack.url, port: opts.proxyPort ?? 8301 });
    // 15 per arm is enough for the verdict, which reads per-arm counts that Flagsmith returns
    // below its 50-identity inference floor too; 60 (--full-results) also fills lift and
    // chance to win in the summary.
    const minPerArm = opts.minPerArm ?? (opts.fullResults ? 60 : DEFAULT_MIN_PER_ARM);
    const minConversions = opts.minConversions ?? 5;
    const appEnv = {
      FLAGSMITH_URL: proxy.url,
      FLAGSMITH_API_URL: `${proxy.url}/api/v1/`,
      FLAGSMITH_EVENTS_URL: `${proxy.url}/api/`,
      FLAGSMITH_ENVIRONMENT_KEY: seeded.envKey,
      // Server-side key on the same throwaway environment, for SDKs that evaluate locally.
      FLAGSMITH_SERVER_KEY: seeded.serverKey,
      HEADCOUNT_RUN: runId,
      HEADCOUNT_JOURNAL: paths.journal,
      CI: process.env.CI ?? '',
    };
    if (opts.workers) appEnv.HEADCOUNT_WORKERS = String(opts.workers);
    const shares = armShares(spec);
    const armsWanted = Object.entries(shares).filter(([, p]) => p > 0).map(([k]) => k);
    let total = 0;
    let testExit = 0;
    const rounds = [];
    const journey = opts.driver === 'http' ? loadJourney(resolve(cwd, opts.journey ?? '.headcount/journey.json')) : null;
    if (journey) {
      log.step(`starting the service: ${journey.start ?? '(already running)'}`);
      stopService = await startService(journey, appEnv, { cwd });
    }
    for (let round = 1; round <= 3; round++) {
      let n;
      // Flagsmith computes srm_p_value only from 100 exposed identities; 120 leaves room for
      // journeys that do not finish.
      if (round === 1) n = opts.tracers ?? Math.max(tracersNeeded(spec, minPerArm), srmPatched ? SRM_TRACER_FLOOR : 0);
      else {
        const so_far = readJournal(paths.journal);
        const counts = armCounts(so_far);
        // The spec's floor: at least `minConversions` conversions per arm on the primary metric.
        const primary = spec.metrics?.[0]?.event;
        const conv = primary ? conversionCounts(so_far, primary) : {};
        const anyConv = Object.values(conv).some((x) => x > 0);
        const short = armsWanted.filter((a) => (counts[a] ?? 0) < minPerArm || (anyConv && (conv[a] ?? 0) < minConversions));
        if (!short.length) break;
        // Top up only when the arms are short by chance, not when an arm got no tracer at all
        // or a fault stopped conversions everywhere.
        if (short.some((a) => !(counts[a] > 0))) break;
        const rate = (a) => Math.max(0.05, (conv[a] ?? 0) / Math.max(1, counts[a] ?? 1));
        const deficit = Math.max(
          ...short.map((a) => Math.max((minPerArm - (counts[a] ?? 0)) / shares[a], anyConv ? (minConversions - (conv[a] ?? 0)) / rate(a) / shares[a] : 0)),
        );
        n = Math.ceil(deficit * 1.3) + 4;
      }
      log.step(`${round === 1 ? 'running' : 'topping up with'} ${n} tracer journeys${round === 1 ? ` (at least ${minPerArm} per arm)` : ''}`);
      let r;
      if (opts.driver === 'http') {
        r = await runHttpJourneys({ journey, count: n, offset: total, runId, journalPath: paths.journal, concurrency: opts.workers ?? 8 });
      } else {
        if (!opts.testCommand) throw new HeadcountError('No test command.', 'Pass --test-command "npm run e2e" (the Action input is test-command).');
        r = await runTestCommand({
          command: opts.testCommand,
          cwd,
          env: { ...appEnv, HEADCOUNT_TRACERS: String(n), HEADCOUNT_OFFSET: String(total) },
          logPath: paths.testLog,
          journalPath: paths.journal,
          onProgress: (() => {
            let last = -1;
            let lastAt = 0;
            return (done) => {
              if (done === last || Date.now() - lastAt < 10_000) return;
              last = done;
              lastAt = Date.now();
              log.detail(`${done} of ${n} journeys finished`);
            };
          })(),
        });
      }
      rounds.push({ n, code: r.code, ms: r.ms });
      testExit = testExit || r.code;
      total += n;
    }
    const journal = readJournal(paths.journal);
    timing.drive = Date.now() - t;
    const finished = journal.filter((j) => !j.provisional).length;
    const unfinishedJourneys = journal.length - finished;
    log.detail(`${finished} journeys finished${unfinishedJourneys ? `, ${unfinishedJourneys} did not` : ''}; per arm ${JSON.stringify(armCounts(journal))}`);
    if (unfinishedJourneys) notes.push(`${unfinishedJourneys} test journeys did not finish (test failures or timeouts). Their tracers may or may not have reached Flagsmith, so each check accepts them either way.`);
    if (testExit) notes.push(`The test command exited ${testExit}; its output is in ${relative(cwd, paths.testLog).startsWith('..') ? paths.testLog : relative(cwd, paths.testLog)}.`);
    if (!finished) {
      throw new HeadcountError(
        `The tests ran but recorded no tracer journeys (exit ${testExit}).`,
        `Make sure the tests read HEADCOUNT_RUN and append to HEADCOUNT_JOURNAL; see the test log at ${paths.testLog}.`,
      );
    }

    // ---- settle ----
    t = Date.now();
    log.step('waiting for the app to finish sending events');
    await settleEvents(proxy, { quietMs: opts.settleMs ?? journey?.settle_ms ?? 4000, maxMs: Math.max(30_000, (journey?.settle_ms ?? 0) * 3) });
    await stopService();
    stopService = async () => {};
    timing.settle = Date.now() - t;

    // ---- refresh ----
    t = Date.now();
    log.step("asking Flagsmith to refresh exposures and results");
    const fsData = await refreshAndRead(seeded.client, seeded.envKey, seeded.experimentId, { log });
    timing.refresh = Date.now() - t;

    // ---- judge ----
    // What the Flagsmith dashboard would show a person watching the experiment.
    const experimentRead = await seeded.client.getExperiment(seeded.envKey, seeded.experimentId).catch(() => ({}));
    const dashboardStatus = experimentRead.status ?? null;
    // Only what the "Flagsmith says" line reads (src/flagsmith-state.mjs); no timestamps.
    const experimentState = experimentRead.status || experimentRead.experiment_rollout
      ? { status: experimentRead.status ?? null, experiment_rollout: { rollout_percentage: experimentRead.experiment_rollout?.rollout_percentage ?? null } }
      : null;
    const factsOpts = { feature: spec.feature.name, tracerPrefix };
    const facts = tracerFacts(proxy.records, factsOpts);
    const { sent, journal: judgedJournal } = buildSent(journal, facts, otherExposures(proxy.records, factsOpts));
    const failedLookups = failedLookupCount(proxy.records, tracerPrefix);
    if (failedLookups) {
      notes.push(
        `${failedLookups} flag lookups failed upstream (non-2xx from Flagsmith)${sent.indeterminate ? `; ${sent.indeterminate} finished journeys whose every lookup failed were treated as unfinished` : ''}.`,
      );
    }
    const verdict = judge({ spec, sent, flagsmith: { ...fsData, metrics: seeded.metrics, srmPatched } });
    const instance = verdict.passed ? null : await inspectInstance(seeded, spec);
    if (verdict.quarantined > 0) {
      // Flagsmith's API gives only the count; on a Flagsmith-database instance the events table
      // names them. Identifiers are tracer ids we generated, so the query is built from safe text.
      const safe = (s) => String(s).replace(/'/g, "''");
      const rows = await stack.sql(
        `select identifier, string_agg(distinct coalesce(value, ''), ',') from experimentation_sdkexperimentationevent ` +
          `where environment_key = '${safe(seeded.envKey)}' and event = '$flag_exposure' and feature_name = '${safe(spec.feature.name)}' ` +
          `group by identifier having count(distinct coalesce(value, '')) > 1 order by identifier limit 20`,
      );
      if (rows?.length) {
        instance.quarantined = rows.map(([identifier, values]) => ({ identifier, variants: values.split(',') }));
        notes.push(
          `Quarantined (from the events table): ${instance.quarantined.map((q) => `${q.identifier} saw ${q.variants.map((v) => v || '(no key)').join(' and ')}`).join('; ')}.`,
        );
      }
    }
    const diff = loadDiff({ diffFile: opts.diffFile, base: opts.base, cwd });
    const causes = verdict.passed
      ? []
      : findCauses({ spec, verdict, records: proxy.records, facts, journal: judgedJournal, instance, diff, tracerPrefix });
    timing.total = Date.now() - started - (timing.teardown ?? 0);

    const result = {
      run: runId,
      passed: verdict.passed,
      spec,
      verdict,
      causes,
      timing,
      notes,
      metrics: seeded.metrics,
      exposures: fsData.exposures,
      results: fsData.results,
      flagsmithVersion: stack.version,
      flagsmithPatches: stack.patches ?? [],
      tracersSent: finished,
      unfinishedJourneys,
      rounds,
      instance,
      paths,
    };
    // Impact in users (weekly-traffic): lines on a red check only; a bad value becomes a note.
    result.impact = impactFor(result, opts.weeklyTraffic);
    result.experiment = experimentState;
    result.flagsmith = flagsmithState(result);
    if (result.impact.note) notes.push(result.impact.note);

    // Flagsmith's own results page, before teardown. Never changes the verdict.
    if (opts.dashboardScreenshot === false) result.dashboard = { status: 'off', files: [], note: null };
    else {
      t = Date.now();
      log.step("capturing Flagsmith's own results page");
      result.dashboard = await captureDashboard({ cwd, outDir, baseUrl: stack.url, login: seeded.login, projectId: seeded.projectId, envKey: seeded.envKey, experimentId: seeded.experimentId, log }).catch((err) => ({
        status: 'skipped',
        files: [],
        note: `Flagsmith's dashboard was not captured: ${err?.message ?? err}.`,
      }));
      timing.screenshot = Date.now() - t;
      result.dashboard.artifact = process.env.HEADCOUNT_REPORT_ARTIFACT || null;
      if (result.dashboard.status === 'captured') log.detail(`saved ${result.dashboard.files.join(', ')}`);
      else log.warn(result.dashboard.note);
    }

    writeFileSync(paths.records, JSON.stringify(proxy.records, null, 1));
    writeFileSync(join(outDir, 'experiment.json'), JSON.stringify(spec, null, 2));
    writeFileSync(paths.flagsmith, JSON.stringify({ exposures: fsData.exposures, results: fsData.results, metrics: seeded.metrics, instance, experiment: experimentState }, null, 1));
    const md = markdownSummary(result);
    writeFileSync(paths.summary, md);
    writeFileSync(
      paths.result,
      JSON.stringify(
        {
          run: runId,
          passed: verdict.passed,
          rows: verdict.rows,
          causes,
          timing,
          notes,
          tracers: finished,
          unfinished: unfinishedJourneys,
          perArm: armCounts(journal),
          rounds,
          flagsmithVersion: stack.version,
          flagsmithPatches: stack.patches ?? [],
          speed: { preMigrated: stack.preMigrated, taskMode: stack.taskMode },
          dashboardStatus,
          flagsmith: result.flagsmith,
          dashboard: result.dashboard ? { status: result.dashboard.status, files: result.dashboard.files, note: result.dashboard.note } : null,
        },
        null,
        1,
      ),
    );
    // badge.svg beside result.json: the verdict as a shareable badge; never fails the run.
    writeBadge(outDir, verdict);
    if (opts.summaryFile) appendFileSync(opts.summaryFile, md);
    if (opts.annotate) {
      // GitHub annotations take paths from the repository root, not the working directory.
      const root = process.env.GITHUB_WORKSPACE ?? gitTopLevel(cwd) ?? cwd;
      for (const line of annotations(result, { experimentFile: relative(root, experimentFile).replace(/\\/g, '/'), diffRoot: root, cwd })) {
        process.stdout.write(`${line}\n`);
      }
    }
    return result;
  } finally {
    if (onSignal) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
    await stopService();
    if (proxy) await proxy.close();
    if (stack && !opts.stack) {
      if (opts.keep) log.warn(`--keep: Flagsmith left running at ${stack.url} (docker compose -p ${stack.project} down -v to remove)`);
      else {
        const t = Date.now();
        log.step('tearing down the throwaway Flagsmith');
        await stack.down();
        timing.teardown = Date.now() - t;
      }
    }
  }
}

export { terminalReport };
