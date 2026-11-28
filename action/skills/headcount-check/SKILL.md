---
name: headcount-check
description: Checks that a branch still lets Flagsmith count its A/B experiment before the branch is pushed - runs the Headcount static lint (under a second, no Docker), fixes what it finds, then runs the full Headcount check against a throwaway open-source Flagsmith and reads the verdict from Flagsmith's own exposures and results. Use when you edited code that reads a Flagsmith experiment flag (getExperimentFlag, getValue, hasFeature), tracks events (trackEvent, flushEvents, posts to /api/v1/events), identifies or logs out users (identify, logout, reset, traits), or changed .headcount/experiment.json, and before saying such a change is ready, or when a Headcount CI check failed.
license: MIT
compatibility: Needs Node 20+ and the Headcount CLI (bin/headcount.mjs, npm package headcount-ci). The full check also needs Docker with Linux containers and the app's own end-to-end tests set up as Headcount tracers. Lint needs neither.
metadata:
  version: "1.0"
---

# Check a branch's experiment instrumentation with Headcount

A pull request can pass every unit test and still stop Flagsmith from counting one arm of a
running experiment: an event renamed, `identify()` moved after the flag read, a flush deleted.
Headcount catches that before merge. `headcount lint` reads the source in under a second;
`headcount run` boots open-source Flagsmith, recreates the experiment from
`.headcount/experiment.json`, drives the app's own tests as tracer users and fails when Flagsmith's
own endpoints do not count an arm. This skill runs both, in that order, and fixes what it can.

## Ground rules

- **Never call the change green without a passing `run`.** Only `run` exiting 0 is green. A clean
  lint is "lint clean, full check not run", and you say so in those words, with the reason.
- Never hand-edit `.headcount/experiment.json`. It is an export of the live experiment; editing it
  makes the check test something that is not live. Changes come from `headcount export`.
- Never ask for, print, store or commit a Flagsmith admin key or token. If `export` needs one, the
  person runs it, or it is already in their environment.
- Never change a fix's intent to make a check pass: no deleting a metric, a consent guard, a test,
  or a tracer journal line. Ask instead.
- Exit codes are the same for every command: **0** pass, **1** fail (findings or an arm not
  counted), **2** could not run (not a verdict on the experiment).

## The helper

`scripts/check.mjs` (in this skill's folder; call it by its full path, run it from the app's
repository) calls the CLI with `--json` and prints a few lines per finding, each with the fix to
try. It finds the CLI from `--headcount <path to bin/headcount.mjs>`, `HEADCOUNT_BIN`, or
`node_modules/headcount-ci`. If none exists, ask the person to add it
(`npm i -D github:ayushagarwalhere/headcount`). **Do not run `npx headcount`:** the npm package named
`headcount` is someone else's.

```sh
node <skill>/scripts/check.mjs lint                                  # headcount lint --json
node <skill>/scripts/check.mjs run --test-command "<e2e command>"    # headcount run --json
node <skill>/scripts/check.mjs result <run dir>                      # read a finished run
```

Without the helper, call the CLI directly: `node <path>/bin/headcount.mjs lint --json`.

## Step 1: lint, fix, lint again

```sh
node <skill>/scripts/check.mjs lint --base origin/main    # or: headcount lint --json --base origin/main
```

`--base <ref>` (or `--diff-file <patch>`) adds the changed line to each finding. Other options:
`--cwd <dir>` for the app folder, `--src <dirs>` / `--exclude <paths>` (comma-separated),
`--experiment <file>`. Lint takes about 0.3 s including Node start-up on the sample app.

`headcount lint --json` prints `{ ok, errors, warnings, files, ms, findings[], sent, unmatchedEvents,
dynamicEvents }`. Each finding has `rule`, `cause`, `level` (`error` | `warning`), `message`,
`location {file, line, text}` and `change` (the diff line, or null). Errors make exit 1; warnings
alone exit 0.

| Finding (`rule`) | What it means | Fix |
|---|---|---|
| `metric-event-not-sent` | No code sends a metric's event (`trackEvent` or an `event:` posted to `/api/v1/events`). With a near miss named, that string is the bug; a warning when names are computed | Send the exact event, preferably via the app's shared constant. Restore a removed call. Retiring a metric: ask |
| `event-near-miss` | A sent name differs from a metric event by case, separators or a typo; may be on one branch of a conditional only (one arm stops converting) | Use the exact metric event on every branch. A second event for another tool goes *in addition* |
| `identify-after-read` | `identify()` runs after the experiment flag is read in the same function: the exposure is anonymous | Move `await flagsmith.identify(id, traits)` above the read |
| `never-identified` | The flag is read and the app never identifies, or a server-SDK read has no identity | Identify before the read; server: read flags for the identity |
| `conditional-identify` (warning) | `identify()` only runs when a condition holds | Identify on every path that reaches the flag. Consent or legal guard: ask, do not remove it |
| `reset-before-event` | `logout()` / `reset()` runs before `trackEvent` in the same function | `trackEvent`, `await flushEvents()`, then `logout()` |
| `no-flush` | Events or the exposure are not flushed afterwards and nothing flushes on pagehide; or a server-SDK file never calls `close()` | `await flagsmith.flushEvents()` right after, before navigation; server: `await flagsmith.close()` |
| `timestamp-seconds` | A server-side event post sends seconds (`/ 1000`) | `timestamp: Date.now()` (milliseconds) |
| `large-payload` | Event metadata built from `toDataURL`, base64 and the like (a batch over 2 MiB is rejected whole) | Send an id or URL, not the data |
| `unkeyed-variation` | A variation in the export has no key, so that arm is never counted | Fixed in Flagsmith, then re-exported: **ask** |
| `split-unknown-key` | The split names a key no variation has | The file and the live flag disagree: **ask** |
| `trait-not-set` | The audience segment reads a trait the identify call never sets (the message names it and the near miss) | Set that exact trait key. A deliberate rename needs the segment changed in Flagsmith first: ask |
| `flag-never-read` (warning) | No code reads the experiment flag by a name lint can resolve | Read it by a literal or constant; if the read was removed on purpose: ask |

After each fix, run lint again until it exits 0, then go to step 2. Fix only what the finding names;
the details and before/after code for each are in [references/REFERENCE.md](references/REFERENCE.md).
Lint cannot see the warehouse, the rollout, names computed at run time, or call order across files;
that is what step 2 is for.

## Step 2: the full check (when Docker is available)

Do this when Docker runs (`docker info` succeeds) and the repository's tests are set up as tracers
(the Headcount workflow, usually `.github/workflows/*.yml`, has a `test-command:` input; reuse it).

```sh
node <skill>/scripts/check.mjs run --test-command "npx playwright test tests/e2e/checkout.spec.mjs" --workers 2
```

The helper first checks Docker, then refuses (exit 2) if a stack with Headcount's compose project
is already up: Headcount removes that stack before it boots, and it may be someone else's run. Ask
the person; to run beside it set `HEADCOUNT_COMPOSE_PROJECT=<another name>` and `--port <n>` (the
proxy takes n+1); `--replace-stack` only when they say the old stack is theirs to remove. Add
`--dry-run` to print the exact command without running it.

The direct call is `headcount run --test-command "<cmd>" --out-dir <dir> --json`. Useful options:
`--base <ref>` (file:line for causes), `--workers <n>`, `--min-per-arm <n>` (default 15),
`--port <n>` (default 8300), `--keep` (leave Flagsmith up to debug). Once per machine,
`headcount prepare` builds a pre-migrated database image that every later run uses.

**How long:** on the sample app, recorded boot to verdict was 45 s to 2 min 02 s per case with the
pre-migrated image (52 tracer journeys, 2 workers, a shared laptop), and 2 min 42 s without it
(migrations on boot). `prepare` took 5 min 48 s once. A Flagsmith that never comes up fails with
exit 2 after about 10 minutes (`HEADCOUNT_BOOT_TIMEOUT`, default 600 s). Give the command a timeout
of at least 15 minutes, or run it in the background and wait for it; do not start a second run
while one is going.

**Reading it:** the helper prints PASS or FAIL, each failing check, each cause with its fix, and the
paths. In the run folder (`--out-dir`; the helper uses a temp folder):

- `result.json`: `passed`, `rows[]` (`id` = `exposures` | `results` | `conversions` | `coverage` |
  `quarantine` | `other-identities` | `sample-ratio`, with `arm`, `status` pass/fail/info,
  `expected`, `counted`, `text`), `causes[]` (`id`, `because`, `location {file, line, text, kind}`),
  `timing` (ms), `notes`, `tracers`, `unfinished`.
- `summary.md`: the same verdict as the pull-request comment; show it to the person on a failure.
- `report.html`: the page view; on exit 2 it holds the "no verdict" message.

`info` rows never fail a run (`sample-ratio` is informational; `srm_p_value` comes back null for
experiments created through the API). Unfinished journeys are tolerated by design.

## Step 3: on red

**Exit 1.** Fix by cause id, then run lint and the full check again:

| Cause (`id`) | Fix |
|---|---|
| `event-name` | As `event-near-miss`; the cause names the arm when only one is wrong |
| `unidentified` | Events arrived with no identifier: move `logout()` / `reset()` after the flush, or add `identifier` to the server post |
| `identified-late` | As `identify-after-read` |
| `not-flushed` | As `no-flush` |
| `timestamp` | As `timestamp-seconds` |
| `batch-size` | As `large-payload` |
| `outside-rollout` | Tracers were not enrolled: the traits do not match the audience; as `trait-not-set` |
| `unkeyed-variation` | **Ask**: the variation needs a key in Flagsmith, then a re-export |
| `warehouse` | **Ask**: the throwaway environment stored no events; not the app's code |

A failing row with no cause: `coverage` means the tests' `journal()` lines name no metric event
(add the event the journey fires); `quarantine` means one identity was served two variations (each
tracer must be its own user). For any other failing row with no cause, do not guess: show
`summary.md` and ask.

**Exit 2.** Not a verdict. Read the `headcount:` and `next:` lines (stderr). Fix only what is local
and obvious (a wrong `--test-command`, a busy port with `--port`); otherwise report and stop. "The
tests ran but recorded no tracer journeys" means the tests are not set up as tracers: that is a setup
task for the person, not a fix.

## Stop and ask the person when

- Docker is missing or not running: report "lint clean, full check not run: no Docker" and stop.
  CI will run the full check on the pull request.
- `.headcount/experiment.json` changed on the branch and the person did not ask for that change,
  or a finding says the file and the live experiment disagree. A drift check needs the admin
  credential: run `headcount export --check --experiment "<experiment.name>"` only if
  `FLAGSMITH_ADMIN_TOKEN` or `FLAGSMITH_ADMIN_API_KEY` is already set (test with
  `node -e "console.log(!!(process.env.FLAGSMITH_ADMIN_TOKEN || process.env.FLAGSMITH_ADMIN_API_KEY))"`,
  which never prints the value) and `--api` / `--environment` are known (or `FLAGSMITH_API` /
  `FLAGSMITH_ENVIRONMENT` are set). Otherwise ask the person to run it. On drift (exit 1), show the
  drift lines and ask before running `headcount export`, which rewrites the file.
- A finding or cause marked **ask** above, a cause you cannot fix, or a fix that would change the
  product's behaviour (a consent rule, a metric, an event another team reads).
- A stack is already running under Headcount's compose project, or the run exits 2 twice.

## Reporting back

Say which steps ran and their exit codes, each fix as file:line, and the verdict in Headcount's
words, e.g. "lint exit 0; headcount run exit 0, every arm counted (52 tracers)" or "lint exit 0;
full check not run (no Docker)". Real outputs to compare with: [references/EXAMPLES.md](references/EXAMPLES.md).
