import { parseArgs } from 'node:util';
import { resolve, join } from 'node:path';
import { readFileSync, appendFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { c, HeadcountError, setColour, createLog } from './ui.mjs';
import { prepareImage, FLAGSMITH_TAG } from './boot.mjs';
import { run, terminalReport } from './run.mjs';
import { exportCommand } from './export.mjs';

// action/package.json, or the root one when an install left it out; never fatal (lint must start).
const VERSION = (() => {
  for (const p of ['../package.json', '../../package.json']) {
    try {
      return JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')).version;
    } catch {
      // try the next
    }
  }
  return 'unknown';
})();

const HELP = `${c.bold('headcount')} ${VERSION}  Will this pull request break your experiment?

${c.bold('Usage')}
  headcount init       set Headcount up in this repository in one command (headcount init --help)
  headcount run    --test-command "npm run e2e" [options]
  headcount export --api <url> --environment <env key> --experiment <name or id> [--check]
  headcount prepare    build the pre-migrated database image (speeds up every later run)
  headcount lint       static pre-flight in seconds, no Docker (headcount lint --help)
  headcount watch      drift alerts from Flagsmith's organisation webhook (headcount watch --help)
  headcount suggest    one-click fixes for a recorded red run (headcount suggest --help)
  headcount mutate     how many ways to break the experiment your tests catch (headcount mutate --help)
  headcount badge      the experiment health badge for a recorded run (headcount badge --help)
  headcount mcp        Model Context Protocol server on stdio for coding agents (headcount mcp --help)

${c.bold('run')}  Boot open-source Flagsmith, recreate the experiment, drive the tests as tracers,
     and fail when Flagsmith stops counting an arm. Exit 0 pass, 1 fail, 2 could not run.
  --test-command <cmd>   the app's end-to-end tests (Playwright driver)
  --driver http          use .headcount/journey.json instead of a test command
  --experiment <file>    default .headcount/experiment.json
  --cwd <dir>            the app's repository (default: current directory)
  --base <ref>           git ref the pull request is compared with, for file:line causes
  --diff-file <patch>    read the change from a patch file instead of git
  --port <n>             host port for Flagsmith (default 8300); the proxy uses port+1
  --image <ref>          Flagsmith image (default the pinned release; use a pre-migrated cache)
  --min-per-arm <n>      tracers per arm (default 15; the verdict reads per-arm counts)
  --full-results         60 per arm, above Flagsmith's 50-identity floor, so lift and
                         chance to win appear in the summary too
  --workers <n>          parallel test workers
  --keep-rollout         keep the exported rollout % instead of enrolling every tracer
  --keep                 leave Flagsmith running after the run (for debugging)
  --no-premigrated       ignore the image from \`headcount prepare\` and run migrations
  --task-mode processor  use Flagsmith's separate task processor instead of synchronous tasks
  --flagsmith-patches srm  boot the pinned release with a patched file mounted: srm makes
                         Flagsmith return srm_p_value, and the sample-ratio row becomes a
                         check that fails below 0.001 (runs at least 120 tracers)
  --no-dashboard-screenshot  skip the screenshot of Flagsmith's own results page (taken with
                         the app's Playwright, skipped with a note when it is not installed)
  --weekly-traffic <n>   users a week who reach the experiment's flag in production (and match
                         its audience); a red check then says how many users the PR affects
  --summary <file>       append the Markdown summary (the Action passes $GITHUB_STEP_SUMMARY)
  --annotate             print GitHub workflow-command annotations
  --json                 print the result as JSON instead of the report
  --suggest              on a red check, print one-click fixes for causes on lines the change
                         added; with --pr, --commit and --repo (and HEADCOUNT_GITHUB_TOKEN) they
                         are posted as review comments (see also \`headcount suggest --help\`)
  --pr-comment           with --pr and --repo (and HEADCOUNT_GITHUB_TOKEN), keep one comment on
                         the pull request with the verdict, edited in place on every run

${c.bold('export')}  Read the live experiment through the Admin API into .headcount/experiment.json.
  --api <url>            Flagsmith API base, e.g. https://api.flagsmith.com
  --environment <key>    environment key
  --experiment <name|id>
  --out <file>           default .headcount/experiment.json
  --check                compare the live experiment with the committed file (exit 1 on drift)
  Credential: FLAGSMITH_ADMIN_TOKEN or FLAGSMITH_ADMIN_API_KEY. Used on this machine only.
`;

export async function main(argv) {
  // `init` writes the workflow, experiment file and tracer helper into an app; see src/init.mjs.
  if (argv[0] === 'init') return (await import('./init.mjs')).initCommand(argv.slice(1));
  // `lint` has its own options and needs no Docker; see src/lint.mjs.
  if (argv[0] === 'lint') return (await import('./lint.mjs')).lintCommand(argv.slice(1));
  // `watch` runs a webhook receiver; see src/webhook.mjs.
  if (argv[0] === 'watch') return (await import('./webhook.mjs')).watchCli(argv.slice(1));
  // `suggest` prints one-click fixes for a recorded run; see src/suggest.mjs.
  if (argv[0] === 'suggest') return (await import('./suggest.mjs')).suggestCommand(argv.slice(1));
  // `mutate` plants known faults in the app's own code and runs the check on each; see src/mutate.mjs.
  if (argv[0] === 'mutate') return (await import('./mutate.mjs')).mutateCommand(argv.slice(1));
  // `mcp` serves the checks to coding agents over the Model Context Protocol; see src/mcp.mjs.
  if (argv[0] === 'mcp') return (await import('./mcp.mjs')).mcpCommand(argv.slice(1));
  // `badge` writes the experiment health badge for a recorded run; see src/badge.mjs.
  if (argv[0] === 'badge') return (await import('./badge.mjs')).badgeCommand(argv.slice(1));
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'test-command': { type: 'string' },
      driver: { type: 'string' },
      journey: { type: 'string' },
      experiment: { type: 'string' },
      cwd: { type: 'string' },
      base: { type: 'string' },
      'diff-file': { type: 'string' },
      port: { type: 'string' },
      image: { type: 'string' },
      'min-per-arm': { type: 'string' },
      'full-results': { type: 'boolean' },
      tracers: { type: 'string' },
      workers: { type: 'string' },
      'keep-rollout': { type: 'boolean' },
      keep: { type: 'boolean' },
      summary: { type: 'string' },
      annotate: { type: 'boolean' },
      json: { type: 'boolean' },
      quiet: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      'run-id': { type: 'string' },
      'out-dir': { type: 'string' },
      api: { type: 'string' },
      environment: { type: 'string' },
      out: { type: 'string' },
      check: { type: 'boolean' },
      'no-premigrated': { type: 'boolean' },
      'no-dashboard-screenshot': { type: 'boolean' },
      'task-mode': { type: 'string' },
      'flagsmith-patches': { type: 'string' },
      'weekly-traffic': { type: 'string' },
      suggest: { type: 'boolean' },
      pr: { type: 'string' },
      commit: { type: 'string' },
      repo: { type: 'string' },
      'working-directory': { type: 'string' },
      'pr-comment': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values['no-color']) setColour(false);
  const command = positionals[0];
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.help || !command) {
    console.log(HELP);
    return command ? 0 : 2;
  }

  try {
    if (command === 'run') {
      const port = Number(values.port ?? process.env.HEADCOUNT_PORT ?? 8300);
      const result = await run({
        cwd: values.cwd,
        experiment: values.experiment,
        testCommand: values['test-command'],
        driver: values.driver,
        journey: values.journey,
        base: values.base,
        diffFile: values['diff-file'] ? resolve(values['diff-file']) : undefined,
        port,
        proxyPort: port + 1,
        image: values.image,
        minPerArm: values['min-per-arm'] ? Number(values['min-per-arm']) : undefined,
        fullResults: values['full-results'],
        tracers: values.tracers ? Number(values.tracers) : undefined,
        workers: values.workers ? Number(values.workers) : undefined,
        keepRollout: values['keep-rollout'],
        keep: values.keep,
        summaryFile: values.summary,
        annotate: values.annotate,
        quiet: values.quiet,
        runId: values['run-id'],
        outDir: values['out-dir'],
        project: process.env.HEADCOUNT_COMPOSE_PROJECT,
        preMigrated: values['no-premigrated'] ? false : 'auto',
        taskMode: values['task-mode'] ?? 'sync',
        flagsmithPatches: values['flagsmith-patches'] ?? process.env.HEADCOUNT_FLAGSMITH_PATCHES ?? '',
        dashboardScreenshot: !values['no-dashboard-screenshot'],
        weeklyTraffic: values['weekly-traffic'] ?? process.env.HEADCOUNT_WEEKLY_TRAFFIC,
      });
      await import('./report-html.mjs').then((m) => m.writeHtmlReport(result)).catch((err) => console.error(`headcount: report.html not written (${err.message})`));
      // One-click fixes: printed, appended to the summary, and posted when a pull request is given.
      const suggested = values.suggest
        ? await import('./suggest.mjs')
            .then((m) => m.suggestAfterRun(result, { cwd: values.cwd, base: values.base, diffFile: values['diff-file'] ? resolve(values['diff-file']) : undefined, workingDirectory: values['working-directory'], summaryFile: values.summary, post: Boolean(values.pr), pr: values.pr, commitId: values.commit, repo: values.repo }))
            .catch((err) => (console.error(`headcount: suggestions skipped (${err.message})`), null))
        : null;
      // The verdict as one sticky comment in the pull request conversation; never fails the job.
      if (values['pr-comment'] && values.pr) await import('./pr-comment.mjs').then((m) => m.prCommentAfterRun(result, { pr: values.pr, commitId: values.commit, repo: values.repo, workingDirectory: values['working-directory'], suggestions: suggested?.outcome ?? null, summaryFile: values.summary })).catch((err) => console.error(`headcount: pull request comment skipped (${err.message})`));
      if (values.json) console.log(JSON.stringify({ passed: result.passed, rows: result.verdict.rows, causes: result.causes, timing: result.timing }, null, 1));
      else process.stdout.write(`${terminalReport(result)}\n`);
      if (suggested?.suggestions.length && !values.json) process.stdout.write(`${(await import('./suggest.mjs')).suggestionsText(suggested.suggestions)}\n`);
      return result.passed ? 0 : 1;
    }
    if (command === 'prepare') {
      const started = Date.now();
      const log = createLog({ start: started });
      log.step(`building the pre-migrated database image for Flagsmith ${FLAGSMITH_TAG}`);
      const ref = await prepareImage({ image: values.image, log });
      log.step(`built ${ref}; \`headcount run\` now uses it automatically`);
      return 0;
    }
    if (command === 'export') {
      const out = resolve(values.cwd ?? '.', values.out ?? '.headcount/experiment.json');
      const { drift } = await exportCommand({
        api: values.api ?? process.env.FLAGSMITH_API,
        token: process.env.FLAGSMITH_ADMIN_TOKEN,
        apiKey: process.env.FLAGSMITH_ADMIN_API_KEY,
        environment: values.environment ?? process.env.FLAGSMITH_ENVIRONMENT,
        experiment: values.experiment,
        out,
        check: values.check,
      });
      if (values.check) {
        if (!drift.length) {
          console.log(`${c.green('No drift.')} The live experiment matches ${out}.`);
          return 0;
        }
        console.log(`${c.yellow('Drift:')} the live experiment no longer matches ${out}:`);
        for (const d of drift) console.log(`  ${d}`);
        console.log(c.grey('Run `headcount export` again and commit the file so the check tests what is live.'));
        return 1;
      }
      console.log(`Wrote ${out}. Commit it; it holds no keys.`);
      return 0;
    }
    console.error(`Unknown command "${command}".\n`);
    console.log(HELP);
    return 2;
  } catch (err) {
    const known = err instanceof HeadcountError;
    if (known) {
      console.error(`\n${c.red('headcount:')} ${err.message}`);
      if (err.hint) console.error(`${c.grey('next:')} ${err.hint}`);
    } else console.error(err);
    // The HTML report's "no verdict" page, when the run had a known output folder.
    if (command === 'run' && values['out-dir']) {
      try {
        const { errorReport } = await import('./report-html.mjs');
        const dir = resolve(values['out-dir']);
        mkdirSync(dir, { recursive: true });
        let spec;
        try {
          spec = JSON.parse(readFileSync(resolve(values.cwd ?? '.', values.experiment ?? '.headcount/experiment.json'), 'utf8'));
        } catch {
          spec = undefined;
        }
        writeFileSync(
          join(dir, 'report.html'),
          errorReport({ message: known ? err.message : String(err?.message ?? err), hint: known ? err.hint : null, spec, run: values['run-id'] ?? '' }),
        );
        // badge.svg says "no verdict" rather than keeping a previous run's colour.
        (await import('./badge.mjs')).writeBadge(dir, null);
      } catch {
        // the HTML page is a convenience; the terminal and summary already carry the error
      }
    }
    // Replace a stale pass or fail comment with "could not run" (not a verdict).
    if (command === 'run' && values['pr-comment'] && values.pr) await import('./pr-comment.mjs').then((m) => m.prCommentAfterRun(null, { error: known ? err.message : String(err?.message ?? err), pr: values.pr, commitId: values.commit, repo: values.repo, summaryFile: values.summary })).catch(() => {});
    // A check that could not run must not look like an experiment failure on the pull request.
    if (values.summary && command === 'run') {
      const md = [
        '## ⚠️ Headcount could not run',
        '',
        'This is not a verdict on the experiment: the check stopped before Flagsmith could count anything.',
        '',
        `> ${String(known ? err.message : err?.stack ?? err).split('\n').join('\n> ')}`,
        ...(known && err.hint ? ['', `**Next:** ${err.hint}`] : []),
        '',
      ].join('\n');
      try {
        appendFileSync(values.summary, md);
      } catch {
        // the summary file is a convenience
      }
    }
    return 2;
  }
}
