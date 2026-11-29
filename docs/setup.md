# Setup in your repo

[Back to the README](../README.md)

A tracer is a test user Headcount creates, one per run of your journey test. An arm is one variant of the experiment.

## Quick start: headcount init

At the root of your repository:

```sh
npx -y github:ayushagarwalhere/headcount#v1 init --dry-run   # see what it would do
npx -y github:ayushagarwalhere/headcount#v1 init             # or: init --lint-only
```

It reads your app (package.json, Playwright and the journey spec, the flag read with `getExperimentFlag()`, the events sent with `trackEvent()`, an existing `.headcount/experiment.json`) and then:

- writes `.github/workflows/headcount.yml`: the full check below, with your spec as the test command, or with `--lint-only` the lint-only job with SARIF upload to code scanning ([lint-quickstart.md](lint-quickstart.md));
- runs the export into `.headcount/experiment.json` when you pass `--api` and `--env` with `FLAGSMITH_ADMIN_API_KEY` set, or prints the exact `export` command to run (the admin key stays on your machine; CI never sees it);
- copies the tracer helper next to your journey spec and prints the lines to add to the test;
- ends with a checklist and the next command.

It never overwrites a file that differs; it prints the diff and you rerun with `--yes`. Exit 0 done, 1 something left undone, 2 could not run. `init --help` lists every option. The steps below are what it does, by hand.

## The job

The whole job, as the sample app runs it:

```yaml
jobs:
  experiment-still-counted:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npx playwright install --with-deps chromium
      - uses: ayushagarwalhere/headcount/action@v1
        with:
          test-command: npx playwright test tests/e2e/checkout.spec.mjs
```

The last step is the only new one if you already run Playwright. It needs a Linux runner with Docker (`ubuntu-latest`).

## Steps

1. Export the experiment once, on your machine:

   ```sh
   export FLAGSMITH_ADMIN_TOKEN=...   # or FLAGSMITH_ADMIN_API_KEY; used here only
   npx github:ayushagarwalhere/headcount export --api https://api.flagsmith.com \
     --environment <environment key> --experiment "PayPal button at checkout"
   git add .headcount/experiment.json
   ```

   `headcount export --check` later warns when the live experiment has drifted from the committed copy. [webhook.md](webhook.md) does the same from Flagsmith's webhook.

2. Let your journey test act as tracers. Copy [`sample-app/tests/e2e/headcount.mjs`](../sample-app/tests/e2e/headcount.mjs) (a few dozen lines), declare one test per tracer with `tracers()`, sign in as `tracer(t).id`, call `progress()` as the journey goes and `journal()` when it is done:

   ```js
   for (const t of tracers()) {
     test(headcount ? `checkout (tracer ${t})` : 'checkout', async ({ page }) => {
       const { id } = tracer(t);
       progress({ tracer: id });
       // ... sign in as id, open checkout, read the arm the page shows ...
       progress({ tracer: id, arm });
       // ... pay ...
       journal({ tracer: id, arm, events: { checkout_completed: 1 } });
     });
   }
   ```

   Outside Headcount `tracers()` is `[1]`, so a normal test run still runs the journey once. Do not use Playwright's `repeatEach` for this: Playwright gives every repeat index its own worker process and browser, so each tracer paid a Node start and a Chromium launch (see [run-time.md](run-time.md)). Separate tests share a worker's browser and still get a fresh browser context each, so every tracer is still its own user. Older copies that call `tracer(testInfo)` under `repeatEach` keep working, just slower.

   Point `test-command` at the journey spec. Your app must read its Flagsmith URL and environment key from the environment; Headcount sets `FLAGSMITH_URL`, `FLAGSMITH_API_URL`, `FLAGSMITH_EVENTS_URL` and `FLAGSMITH_ENVIRONMENT_KEY`. A server-side app also gets `FLAGSMITH_SERVER_KEY` (see [server-side.md](server-side.md)).

3. Add the Headcount step shown above. Use a `paths:` filter on the workflow so it only runs when flag or event code changes; the sample's workflow ([`sample-app/.github/workflows/headcount.yml`](../sample-app/.github/workflows/headcount.yml)) shows one.

For a service without a browser, `driver: http` repeats a journey described in `.headcount/journey.json` (see [`action/src/http-driver.mjs`](../action/src/http-driver.mjs)).

## Inputs

From [`action/action.yml`](../action/action.yml):

| Input | Default | What it does |
|---|---|---|
| `test-command` | none | Command that runs the tracer journey spec. Not needed with the http driver. |
| `experiment` | `.headcount/experiment.json` | Path to the committed experiment export. |
| `working-directory` | `.` | Directory of the app under test. |
| `driver` | `tests` | `tests` runs `test-command`; `http` repeats `.headcount/journey.json` against a service. |
| `min-per-arm` | `15` | Tracer identities per arm. 15 is enough for the verdict, which reads Flagsmith's per-arm counts. |
| `full-results` | `false` | `true` sends 60 tracers per arm (above Flagsmith's 50-identity floor) so the summary also shows lift and chance to win. |
| `workers` | `2` | Parallel test workers. |
| `port` | `8300` | Host port for the throwaway Flagsmith (the recording proxy uses port + 1). |
| `cache-image` | `true` | Cache the pre-migrated Flagsmith database image between runs. |
| `artifact-name` | empty | Name for the uploaded run record. Set it per matrix leg if the Action runs more than once in one job name. |
| `base` | the PR base branch | Git ref the pull request is compared with, for file and line in causes. |
| `lint` | `true` | `true` runs `headcount lint` first; its findings do not decide the job. `only` runs lint alone (no Docker). `false` skips it. See [lint.md](lint.md). |
| `lint-src` | everything except node_modules, tests and build output | Comma-separated folders or files lint reads. |
| `lint-sarif` | empty | A path where lint also writes SARIF 2.1.0 for `github/codeql-action/upload-sarif`. See [lint-quickstart.md](lint-quickstart.md). |
| `dashboard-screenshot` | `true` | Screenshots Flagsmith's own results page before teardown. See [dashboard-screenshot.md](dashboard-screenshot.md). |
| `flagsmith-patches` | empty | `srm` boots Flagsmith with the draft sample-ratio fix mounted. See [sample-ratio.md](sample-ratio.md). |

Outputs: `status` (`pass`, `fail` or `error`), `passed` (`true` when every arm is counted), `result` (path to the JSON result) and `lint-status` (`clean`, `findings` or `error`; empty when lint is off).

`HEADCOUNT_BOOT_TIMEOUT` (seconds) changes how long Headcount waits for Flagsmith to boot (see [run-time.md](run-time.md#speed-controls)).
