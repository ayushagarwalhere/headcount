# Will this pull request break your experiment?

Headcount is a GitHub Action that boots stock open-source Flagsmith inside the CI job, copies your running experiment into it, drives your app's own end-to-end tests through every arm, and fails the pull request when Flagsmith's own exposures and results endpoints stop counting an arm.

Flagsmith's [sdk-spec](https://github.com/Flagsmith/sdk-spec) also boots Flagsmith in CI, and it checks that the SDKs behave. Headcount checks something sdk-spec never looks at: that your app, after this pull request, still produces events Flagsmith's results endpoints count for your experiment.

What you add to a repo that already runs Playwright in CI:

- one step in that job,
- one committed file, `.headcount/experiment.json`, written once by `headcount export`,
- about a dozen lines in your journey test so each repetition signs in as a tracer and records what it did,
- your app reading its Flagsmith URL and environment key from environment variables (most already do).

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

## The problem

Someone tidies up checkout and renames `checkout_completed` to `checkoutCompleted`. Or moves `identify()` below the flag read. Or renames the `country` trait your audience segment matches on. Nothing throws. Flagsmith's docs say so plainly: "The SDKs skip events silently rather than throw." The experiment page still says Running. A week later the results page is still on "Collecting data" for one arm, and that week of traffic is gone.

Headcount catches it on the pull request, before merge, using the real engine.

## What a red check looks like

This is the top of the job summary Headcount wrote for the `paypal-only-event-name` pull request in the sample app, which sends `checkoutCompleted` from the PayPal button only (52 synthetic tracer identities; produced by `node faults/bench.mjs --only paypal-only-event-name`):

> **❌ Headcount: this pull request breaks the experiment**
>
> - **variation show-paypal: 25 exposures counted of 25 sent, 0 of 19 Checkout Completion counted.** Metric expects checkout_completed, app sends checkoutCompleted in variation show-paypal.
>
> | Arm | Tracers sent | Exposures counted | Metric | Identities in results | Metric value | Tests fired |
> |---|--:|--:|---|--:|--:|--:|
> | `control` | 27 | 27 | Checkout Completion | 27 | 20 | 20 |
> | `show-paypal` | 25 | 25 | Checkout Completion | 25 | **0** | 19 |
>
> **The event name does not match the metric exactly.** Metric expects checkout_completed, app sends checkoutCompleted in variation show-paypal. `public/app.mjs:68`

Every number in it came back from Flagsmith's exposures and results endpoints, except "Tracers sent" and "Tests fired", which are what the tests recorded. Control still counts, so the dashboard shows a healthy experiment while the PayPal arm loses every conversion. The same cause is printed as an inline annotation on `public/app.mjs` line 68.

## Flagsmith's own results page

Every number above comes from Flagsmith, but a job summary is still Headcount talking. So after the verdict, before teardown, Headcount opens the throwaway instance's own dashboard (the pinned image serves it on the same port as the API), logs in as the user the run signed up, opens the experiment's page and saves it as `flagsmith-results.png` (and the experiments list as `flagsmith-experiments.png`) next to `summary.md`. The Action uploads both in the report artifact, the job summary says "Flagsmith's own results page: see the `flagsmith-results` screenshot in the `headcount-report-…` artifact", and `report.html` shows it under Flagsmith's results (embedded when the PNG is under 450 KB, linked otherwise).

From a later run of the same `paypal-only-event-name` fault (26 tracers per arm this time): Flagsmith's dashboard says Running, control converts at 80.8%, and the only hint is a "Collecting data" banner, while Headcount's check is red because the PayPal arm counted 0 of 18 conversions. (Here the dashboard does show show-paypal at 0.0%, but nothing on it says the experiment is broken: a 0% arm reads as a losing variation, not a lost event.)

![Flagsmith's dashboard for the PayPal experiment during the red run: status Running, 52 users enrolled, control 26 exposures at 80.8%, show-paypal 26 exposures at 0.0%](action/docs/flagsmith-results-paypal-only-event-name.png)

It took 30.9 s on this laptop (login, the experiment page, the list page), after the verdict and outside "boot to verdict".

- Playwright comes from the app under test, the same install the tracer tests use; Headcount itself still has no dependencies. If the app has no Playwright, or Chromium will not start, or the page does not load within 90 s, the shot is skipped with a note in the summary. It never changes the verdict or the exit code.
- Dates the dashboard renders (the "started" fact, "As of" lines, chart axis labels) are covered with grey boxes in the shot.
- `dashboard-screenshot: false` (CLI `--no-dashboard-screenshot`) turns it off.

## Try these

The sample app, Kiln & Co., re-creates Flagsmith's own [PayPal button example](https://docs.flagsmith.com/experimentation/example-paypal-button): flag `paypal_button`, variation `show-paypal`, metric event `checkout_completed`. Each planted fault below is one small pull request; each patch is in `sample-app/faults/`.

<!-- SLOT: links to the open pull requests on the sample repo, one per fault, once the repos exist. -->

- `event-name-case.patch` renames the conversion event to camelCase.
- `paypal-only-event-name.patch` sends `checkoutCompleted` from the PayPal button only, so one arm stops converting.
- `logout-before-conversion.patch` signs the shopper out before the conversion is tracked.
- `identify-at-checkout.patch` identifies the shopper after the experiment flag is read.
- `variation-without-key.patch` re-exports the experiment after the variation lost its key.
- `rename-country-trait.patch` renames the trait the audience segment matches on.
- `drop-explicit-flush.patch` removes the two `flushEvents()` calls.
- `server-side-conversion-seconds.patch` moves the conversion to the server and sends seconds instead of milliseconds.
- `receipt-image-on-event.patch` attaches a receipt image to the conversion event.
- `server-event-names-from-config.patch` makes the checkout API read its event name from a JSON tracking plan (`checkout.completed`).
- `server-close-in-exit-hook.patch` moves the server SDK's `close()` into `process.on('exit')` and batches events every five minutes.
- `server-country-lowercase.patch` lower-cases the country code the checkout API passes as the `country` trait.
- `identify-on-first-order.patch` moves `identify()` into `lib/session.mjs`, called when the order is placed.
- `consent-gate-germany.patch` skips `identify()` for shoppers in Germany. Headcount passes this one, on purpose; see Limitations.

## Planted-fault results

One planted pull request per cause in Flagsmith's troubleshooting list, plus a second event-name case where only one arm renames the event, and one that Headcount is not expected to catch. Four more repeat four of those causes in shapes static analysis cannot see; three of them run on the server-side checkout API with local evaluation (see "Server-side arm and local evaluation" below). "Stock pipeline" is the sample app's unit tests plus the experiment status Flagsmith's dashboard showed during the same run.

| Planted pull request | Cause (Flagsmith troubleshooting list) | Path | Stock pipeline: unit tests / dashboard | Lint (static) | Headcount | Causes Headcount named | Tracers per arm (floor) | Boot to verdict |
|---|---|---|---|---|---|---|--:|--:|
| No change (baseline) | none | browser | pass / running | clean | Passes | none | 15 | 56 s |
| No change (baseline), checkout API | none | server, local eval | pass / running | clean | Passes | none | 15 | 40 s |
| Use camelCase for analytics event names | Event names match your metrics exactly, including case. | browser | pass / running | error: event-name | Fails the PR | The event name does not match the metric exactly | 15 | 45 s |
| Report PayPal orders with their own completion event | Event names match your metrics exactly, including case (here in one arm only). | browser | pass / running | error: event-name | Fails the PR | The event name does not match the metric exactly | 15 | 50 s |
| Forget the shopper as soon as the order is placed | The user is identified. | browser | pass / running | error: unidentified | Fails the PR | The user is not identified | 15 | 45 s |
| Identify the shopper lazily, at checkout | The user is identified (before the experiment flag is read). | browser | pass / running | error: identified-late | Fails the PR | The user is identified after the flag lookup | 15 | 45 s |
| Re-export the experiment after the variation was recreated through the API | Every variation of the flag has a label. | browser | pass / running | error: unkeyed-variation | Fails the PR | A variation has no key | 15 | 48 s |
| Rename the country trait to shipping_country | The identity is inside the experiment's rollout (and its audience). | browser | pass / running | error: outside-rollout | Fails the PR | The identity is outside the rollout or the audience | 15 | 59 s |
| Let the SDK batch events on its own timer | Buffered events were sent before your application exited. | browser | pass / running | error: not-flushed | Fails the PR | Events were still buffered when the app exited | 15 | 1 min 30 s |
| Record the conversion on the server, where ad blockers cannot drop it | Event timestamps are within the accepted window. | browser | pass / running | error: timestamp | Fails the PR | Event timestamps are outside the accepted window | 15 | 1 min 11 s |
| Attach the receipt image to checkout_completed for the analytics team | A batch over 2 MiB is rejected whole. | browser | pass / running | error: batch-size | Fails the PR | An event batch is over 2 MiB | 15 | 2 min 02 s |
| Read server-side analytics event names from the tracking plan file | Event names match your metrics exactly, including case (the name is read from a JSON file at run time). | server, local eval | pass / running | clean | Fails the PR | The event name does not match the metric exactly | 15 | 39 s |
| Batch server events every five minutes and flush them in one exit hook | Buffered events were sent before your application exited (close() is called, on a path the process never takes). | server, local eval | pass / running | clean | Fails the PR | Events were still buffered when the app exited | 15 | 30 s |
| Quote shipping on the checkout options, with country codes in lower case | The identity is inside the experiment's rollout (and its audience): the trait is set, with a value the segment does not match. | server, local eval | pass / running | clean | Fails the PR | The identity is outside the rollout or the audience | 15 | 39 s |
| Create Flagsmith identities only for shoppers who place an order | The user is identified (before the experiment flag is read; here identify() moved to another module). | browser | pass / running | clean | Fails the PR | The user is identified after the flag lookup | 15 | 44 s |
| Wait for consent before identifying shoppers in Germany | Not catchable here: the tests only ship to GB, so the broken path never runs in CI. | browser | pass / running | warning only: unidentified | Passes | none | 15 | 57 s |

Planted faults with a cause from the list: 13.
Stock pipeline caught before merge: 0 of 13.
Lint (static, no Flagsmith) failed the pull request: 9 of 13.
Headcount failed the pull request: 13 of 13; named the planted cause: 13 of 13.

Produced by `node faults/bench.mjs` with synthetic tracer identities (`hc-<run>-<n>`) against a throwaway open-source Flagsmith 2.295.2 per case. Speed settings: pre-migrated image, synchronous tasks; Playwright workers: 2. Machine: win32 10.0.26300, 12 logical CPUs, 16 GB RAM, shared with other workloads. Times are boot to verdict on that machine, not on a CI runner.

Rows re-run with the current engine: both baselines, the four lint-blind faults, event-name-case and identify-at-checkout (same verdicts and causes as before). The other eight rows (seven faults and the consent-gate negative) come from the earlier recorded run of the same patches. Those patches touch only the browser path, which has not changed since. The engine has changed: the seed now also creates a server key. The Lint column is `node faults/lint-bench.mjs` on the same patch.

## Lint: a first opinion in under a second

`headcount lint` is a static pre-flight. It reads the app's source and `.headcount/experiment.json`, runs nothing, and needs no Docker and no Flagsmith. In the Action it runs before Flagsmith boots (input `lint`, default `true`), so its findings are annotated on the pull request while the full check is still starting. It looks for the causes on Flagsmith's troubleshooting list that leave a mark in the code:

| Rule | Cause it points at |
|---|---|
| Every metric's event is sent somewhere (`trackEvent`, or an `event:` field posted to `/api/v1/events`) with exactly that name; a near miss (case, camel or snake, a small typo) is named, including one sent on one branch of a conditional only. Events no metric counts are listed, not flagged. | Event names match your metrics exactly |
| `identify()` runs after the experiment flag is read in the same function; the app never identifies; a server-SDK read with no identity; `logout()` or `reset()` before `trackEvent` in the same function; `identify()` behind a condition (warning) | The user is identified |
| A function that reads the flag or tracks an event with no `flushEvents()` after it and no pagehide flush; a server-SDK file with no `close()` | Buffered events were sent before the app exited |
| A `timestamp:` on a server-side event post that divides by 1000 (seconds, not milliseconds) | Event timestamps are within the accepted window |
| Event metadata built from `toDataURL`, base64 and the like, with a size estimate when the canvas size is in the code | A batch over 2 MiB is rejected whole |
| A variation in the export with no key; a split share naming no variation key | Every variation has a label |
| A trait the audience segment reads that the identify path never sets (per call site, following helper functions and spreads) | The identity is inside the rollout and audience |

```sh
node bin/headcount.mjs lint                       # in the app's folder; --base origin/main for diff lines
node bin/headcount.mjs lint --json                # machine-readable
node bin/headcount.mjs lint --annotate --summary "$GITHUB_STEP_SUMMARY"
```

Exit codes: 0 no errors, 1 errors found, 2 could not run. With `lint: true` its findings annotate the PR but do not decide the job; with `lint: only` the job is lint alone and fails on lint errors; `lint: false` turns it off. GitLab: extend `.headcount-lint` from the same template.

Measured on the planted faults (`node faults/lint-bench.mjs` in the sample app):

| Planted pull request | Planted cause | Lint result | Causes lint named | Named the planted cause | Same without the diff | Lint time (median) | Process time (median) |
|---|---|---|---|---|---|--:|--:|
| No change (baseline) | none | clean (exit 0) | none | n/a | yes | 93 ms | 256 ms |
| Use camelCase for analytics event names | event-name | error (exit 1) | event-name | yes | yes | 107 ms | 271 ms |
| Report PayPal orders with their own completion event | event-name | error (exit 1) | event-name | yes | yes | 105 ms | 272 ms |
| Forget the shopper as soon as the order is placed | unidentified | error (exit 1) | unidentified | yes | yes | 112 ms | 274 ms |
| Identify the shopper lazily, at checkout | identified-late | error (exit 1) | identified-late | yes | yes | 100 ms | 272 ms |
| Re-export the experiment after the variation was recreated through the API | unkeyed-variation | error (exit 1) | unkeyed-variation | yes | yes | 123 ms | 317 ms |
| Rename the country trait to shipping_country | outside-rollout | error (exit 1) | outside-rollout | yes | yes | 101 ms | 258 ms |
| Let the SDK batch events on its own timer | not-flushed | error (exit 1) | not-flushed | yes | yes | 117 ms | 279 ms |
| Record the conversion on the server, where ad blockers cannot drop it | timestamp | error (exit 1) | timestamp | yes | yes | 101 ms | 276 ms |
| Attach the receipt image to checkout_completed for the analytics team | batch-size | error (exit 1) | batch-size | yes | yes | 95 ms | 255 ms |
| Read server-side analytics event names from the tracking plan file | event-name | clean (exit 0) | none | no | yes | 107 ms | 277 ms |
| Batch server events every five minutes and flush them in one exit hook | not-flushed | clean (exit 0) | none | no | yes | 101 ms | 262 ms |
| Quote shipping on the checkout options, with country codes in lower case | outside-rollout | clean (exit 0) | none | no | yes | 96 ms | 250 ms |
| Create Flagsmith identities only for shoppers who place an order | identified-late | clean (exit 0) | none | no | yes | 98 ms | 250 ms |
| Wait for consent before identifying shoppers in Germany | none | warning only (exit 0) | unidentified | n/a | yes | 104 ms | 254 ms |

Planted faults with a cause from the list: 13.
Lint flagged 9 of 13 (at error level, failing the lint step: 9 of 13); named the planted cause: 9 of 13.
Findings on the unchanged baseline (false positives): 0.
Consent-gate case (the full run passes it, its tests never ship to DE): lint warns (conditional-identify).
Slowest single lint process: 374 ms (node start-up included), over 16 source files.

Produced by `node faults/lint-bench.mjs`: each patch applied to a scratch copy (verified), then `headcount lint --diff-file <patch>` 5 times (median shown) and once with no diff. No Docker, no Flagsmith. Machine: win32 10.0.26300, 12 logical CPUs, 16 GB RAM, shared with other workloads.

What that table does and does not show: the lint rules were written alongside the first ten patches, so 9 of 9 on those says the rules work on the faults they were written for, not how lint does on code it has never seen. The four added afterwards, with the same causes in shapes that leave no mark in the source, show the other side: 0 of 4. Lint is a first opinion and the full run is the verdict, because lint cannot see what Flagsmith counts: whether the environment has a connected warehouse, whether an identity lands inside the rollout, event names computed at run time, call order across functions and files (an `identify()` in another module that runs too late), timestamps that come from a client clock, or batch sizes that depend on real data. It also only reads JavaScript and TypeScript. The other way round, lint warns on the consent-gate case that the full run passes, because the code shows a path the tests never take.

### Server-side arm and local evaluation

"Lint catches all nine, so why boot Flagsmith?" Because the nine were written alongside the rules. Four more planted pull requests repeat four of those causes in shapes that leave nothing a static reader can see. Lint is clean on all four (exit 0, no findings, with or without the diff), and only a live run catches them:

| Planted pull request | Cause | Why the source looks fine |
|---|---|---|
| `server-event-names-from-config` | Event name | The checkout API reads its event name from `service/events.json` (`checkout.completed`). The name only exists at run time, and the browser still sends `checkout_completed`, so lint sees the metric event being sent. |
| `server-close-in-exit-hook` | Not flushed | `close()` is still there, but now sits in `process.on('exit')` with a five-minute flush interval. Exit handlers can't wait for a promise, and a SIGTERM (or a Windows kill) never raises `exit`, so the buffer dies with the process. |
| `server-country-lowercase` | Outside the audience | The `country` trait is still set, just as `gb`. The segment's `IN` condition (`GB,US,DE`) is case-sensitive, both in the SDK's local engine and on the server. |
| `identify-on-first-order` | Identified late | `identify()` moved into `lib/session.mjs` and now runs when the order is placed, after a different function has read the flag. Lint only compares call order within one function. |

The three `server-` faults run through the sample's checkout API, `sample-app/service/checkout-api.mjs`, and Headcount's HTTP driver (`--driver http`). That API uses `@flagsmith/nodejs` 9.5.0 with a server-side key and local evaluation (`enableLocalEvaluation`, environment document refreshed every 60 s). It decides each shopper's payment methods from `paypal_button` and tracks `checkout_completed` server-side, and SIGTERM/SIGINT call `close()`. Headcount's seed now creates a server-side key on the throwaway environment (`POST /environments/{key}/api-keys/`) and passes it to the app as `FLAGSMITH_SERVER_KEY`, next to `FLAGSMITH_ENVIRONMENT_KEY`.

How exposures work with local evaluation. In SDK 9.5.0 source, `getExperimentFlag()` evaluates through `getIdentityFlags()`, which reads the environment document when local evaluation is on. It then buffers a `$flag_exposure` event if the flag is enabled, `experiment.in_experiment` is true and the variant is set. The experiment travels inside the document as a segment override (`experiment-<id>-rollout`, the rollout as a percentage split plus the audience) whose feature state carries `metadata.experiment`. So enrolment is decided locally, with no HTTP call, and the exposure goes out through the event processor like any other event. Verified live against the pinned 2.295.2 stack (probe kept out of the repo): 40 identities evaluated locally and remotely agreed on all 40 variants. The local client fetched the environment document once, made 0 identity lookups and posted 1 event batch. The 30 enrolled identities (GB) came back from Flagsmith's own exposures endpoint as control 11 and show-paypal 19, matching what was evaluated. The 23 conversions showed up as results `n`/`sum` of 11/8 and 19/15. The 5 `gb` and 5 `IN` identities were not enrolled, locally or remotely, and recorded nothing. Two things only a running SDK shows: `environmentRefreshIntervalSeconds: 0` does not turn the refresh off in 9.5.0 (`0 || 60`, unit-tested), and events tracked after `close()` are dropped.

A stale environment document (refresh off, experiment started after the deploy) is a real production fault. Neither check reaches it in CI, though: Headcount starts the service after the experiment starts, so the first document the service fetches already has the experiment. It is not in the benchmark.

With local evaluation the proxy sees no identity lookups, so the cause finder reads enrolment from the events. Tracers that converted under their own identity but sent no exposure, from an app that read the environment document, are named "outside the rollout or the audience".

Measured (both tables above): the full run failed all four pull requests and named the planted cause on all four, at 30 s to 44 s boot to verdict. Lint failed 0 of the 4 (clean, exit 0) and still failed all 9 of the first set. Across all 13: the full run caught 13, lint caught 9, the stock unit tests caught 0. The HTTP baseline (52 tracers against the locally evaluating checkout API) passes: Flagsmith counted 20 of 20 control and 32 of 32 show-paypal exposures and 17 of 17 and 22 of 22 conversions. The proxy record shows 1 environment-document fetch and 0 identity lookups.

Lint is the second it costs to catch the shapes that leave a mark. The full run is there for the ones that don't. Run them yourself: `node faults/bench.mjs --only unchanged-http,server-event-names-from-config,server-close-in-exit-hook,server-country-lowercase,identify-on-first-order` and `node faults/lint-bench.mjs` in `sample-app/`.

## Run time

Every summary prints its own measured run time. These numbers come from local mode on a shared 16 GB laptop running other projects' workloads, not from a CI runner.

Boot to verdict on the unchanged sample app, 52 tracer journeys, 2 Playwright workers, with and without the speed controls:

| Configuration | Verdict | Boot | Seed | Tracer journeys | Refresh | Boot to verdict |
|---|---|--:|--:|--:|--:|--:|
| With speed controls (pre-migrated image, synchronous tasks) | pass | 17.2 s | 4.0 s | 36.1 s (52) | 0.2 s | 1 min 03 s |
| Without (migrations on boot, separate task processor) | pass | 2 min 05 s | 1.7 s | 29.4 s (52) | 1.2 s | 2 min 42 s |

Produced by `node faults/speed.mjs --workers 2` (synthetic tracer identities). The two runs differ in boot (the pre-migrated image skips Flagsmith's migrations) and in task processing; the tracer stage is the same code in both, so its two figures show the run-to-run spread on this machine.

| Measurement | Result | Produced by |
|---|---|---|
| Tracer journeys, 52, one test per tracer (current protocol) | 29.4 s and 36.1 s (the two rows above) | `node faults/speed.mjs` |
| Boot to verdict, 52 tracer journeys, with the speed controls, current protocol | 45 s to 2 min 02 s across the 11 benchmark cases (tracer stage 26.2 s to 96.1 s) | `node faults/bench.mjs` |
| Tracer journeys, 52, Playwright `repeatEach` (previous protocol) | 3.5 min to 18.7 min across the 11 benchmark cases (boot to verdict 3 min 51 s to 22 min 08 s); 125 min 16 s in one earlier speed run | `node faults/bench.mjs`, `node faults/speed.mjs` |
| Flagsmith boot, migrations on start | 2 min 05 s (row above); 190 s and 229 s in two earlier cold boots | `headcount run --no-premigrated` |
| Flagsmith boot, pre-migrated image | 11.1 s to 16.2 s across the latest benchmark cases (13.8 s to 3 min 02 s in the earlier pass under heavier load); 26 s in a separate boot-only test | `headcount prepare`, then `headcount run` |
| Exposures plus results refresh, synchronous tasks | 0.2 s to 0.3 s across the latest benchmark cases (0.2 s to 1.7 s in the earlier pass) | `headcount run` |

Where the time went: the tracer protocol used Playwright's `repeatEach`, and Playwright gives every repeat index its own worker process, so each of the 52 tracers paid a fresh Node start (loading Playwright from a cloud-synced folder on this laptop) and a fresh Chromium launch, and every worker exit was another chance to hang (one earlier run logged two workers force-killed after 300 s). The sample spec now declares one test per tracer; each test still gets a fresh browser context, so a fresh shopper, through the app's real SDK calls. Flagsmith's own part of a journey (identify to last event) measured 1.4 s median in the proxy record.

Boot is bounded: the compose file overrides the image's healthcheck (20 s start period, which marked a migrating Flagsmith unhealthy) with a 600 s start period, and Headcount stops waiting at 630 s and exits 2. `HEADCOUNT_BOOT_TIMEOUT` (seconds) changes both.

The `paths:` filter in the sample workflow is the third speed control: on a pull request that touches no app, test or experiment file, the job does not run at all.

## How it works

```mermaid
flowchart LR
  subgraph dev[Developer machine, once]
    E[headcount export] -->|Admin API, key stays local| F[.headcount/experiment.json]
  end
  subgraph ci[CI job]
    B[docker compose: Flagsmith 2.295.2 + Postgres] --> S[seed: warehouse, segment, keyed flag, metrics, experiment, start]
    T[your e2e tests as tracers hc-run-n] --> A[your app with the real SDK]
    A --> P[recording proxy] --> B
    S --> R[exposures/refresh + results/refresh]
    R --> V[verdict: four checks on Flagsmith's numbers]
    P --> C[cause finder]
    V --> O[PR check, job summary, annotations]
    C --> O
  end
  F --> S
```

1. Boot. A pinned release of open-source Flagsmith (2.295.2) starts in docker compose with `EXPERIMENTATION_ENABLED=true` and events stored in its own Postgres, the built-in "Flagsmith database" warehouse. `TASK_RUN_METHOD=SYNCHRONOUSLY` makes both refreshes compute inside the request, so no task-processor container is needed.
2. Seed. Over the REST API only: a user, organisation, project and environment, the warehouse connection, the audience segment, the multivariate flag with keyed variations (through the `mv-options` endpoint, the only place `key` can be set), the metrics, the experiment with its split and audience, then `start`. Rollout is raised to 100% so every tracer is enrolled; the split and the audience are kept.
3. Drive. Your test command runs with `HEADCOUNT_RUN`, `HEADCOUNT_TRACERS` and `HEADCOUNT_JOURNAL` set, and with your app pointed at a recording proxy in front of Flagsmith. Each repetition signs in as `hc-<run>-<n>`. Headcount sends enough tracers that every arm gets at least 15, with at least 5 conversions per arm, and tops up if chance leaves an arm short. Fifteen is enough because the verdict reads per-arm counts, and Flagsmith returns those below its 50-identity floor too; the floor only holds back lift and chance to win. `full-results: true` sends 60 per arm so those columns fill in as well.
4. Refresh. When the app's event batches stop, Headcount calls `exposures/refresh` and `results/refresh` once each (Flagsmith allows one refresh per five minutes) and reads both payloads.
5. Judge. Four checks, each comparing a number Flagsmith returned with what the tests did.

## The four checks

| Check | Passes when |
|---|---|
| Exposures | For every arm, Flagsmith's exposure count equals the tracers your tests saw in that arm, and is above zero. |
| Results table | Every arm appears in Flagsmith's results for every metric. |
| Conversions | Flagsmith's metric value for each arm matches what the tests fired. Occurrence (distinct identities converted) must match exactly. Count and Sum must be at least what the tests fired and at most the rows Flagsmith accepted for that arm's tracers, as seen by the proxy, so an SDK retry passes and an app that fires twice per order fails. Mean is reported, not asserted. |
| Quarantine | `excluded_identities` is zero: no tracer was served two variations. |

Two cases widen a range without hiding a fault. A journey whose test died part way (a flake, a timeout, an upstream 502) may or may not have reached Flagsmith, so it is accepted either way; it can never make a shortfall pass. Exposures from identities that are not tracers (another spec signing in as a fixed user) are allowed for and listed. A metric no journey journals, such as a `refund_requested` guardrail the happy path never fires, is reported and not asserted; journal `{ refund_requested: 0 }` to assert that it stays at zero.

### Sample ratio

On the stock image the sample-ratio row is information only. In 2.295.2 `srm_p_value` is always null for experiments created through the experiments API: the first rollout zeroes the environment default's allocations, and Flagsmith reads the expected split from there (upstream issue Flagsmith/flagsmith#9128, draft PR #8798). Headcount prints the null and asserts nothing, exactly as before.

With `flagsmith-patches: srm` (CLI `--flagsmith-patches srm`) Headcount boots the same pinned image with one file mounted over it: `compose/patches/srm/services.py`, which is 2.295.2's `services.py` plus the fix drafted in `upstream/srm-p-value/` (read the split from the rollout override; exposures in a variant the split gives no traffic count as a mismatch). Nothing is rebuilt, and the patch is refused with any other image. Flagsmith then returns a number, and the row becomes a fifth check: it fails when `srm_p_value < 0.001`. A run with the patch sends at least 120 tracers, because Flagsmith only computes the value from 100 exposed identities; below that it is still null and the row stays informational, with a line saying why. The bind mount does not work under GitLab docker-in-docker.

Why 0.001. It is the threshold of Flagsmith's own "Sample ratio mismatch detected" caption (`ExperimentMetricScorecard.tsx`) and its docs ("a one-in-a-thousand event or rarer"), so Headcount goes red exactly where Flagsmith's dashboard would warn. Tracers are not hand-placed in arms: each is a fresh identity `hc-<run>-<n>` that Flagsmith buckets by hash, and the run id is new every run, so on a correct app the per-arm counts are a binomial draw and the p-value is close to uniform. The exact binomial chance of a false red at a 50/50 split is 0.067% of runs at 120 exposed identities and 0.10% at 158. A rerun draws new identities, so a false red does not repeat (unless `--run-id` is pinned). The cost is power: at 120 identities and 50/50 an arm has to lose about a third of its exposures before the check fires.

What it adds to the four checks. Those already compare every arm's exposures with the tracers the tests saw there, so any loss of exposures from finished journeys fails the exposures row first. The sample-ratio check covers the slack the other checks allow on purpose: journeys that died before their page showed an arm are accepted either way, so an arm whose journeys die more often than the other's can slip through them. We looked for a planted fault that only this check catches and did not find a realistic one in the sample: every tracer runs the same journey on the same browser, so a one-arm crash hits all of that arm's tracers, and then the exposures row already fails ("no tracer was served"). A partial one-arm loss needs something that differs between shoppers in the same arm, which the sample's tests do not have.

Measured with the patch, on this machine. The sample's baseline passed: 120 tracers, control 68 and show-paypal 52 exposed, `srm_p_value = 0.144` (a chi-square on 68/52 against 50/50 gives the same), 1 min 20 s boot to verdict. The `variation-without-key` fault still failed on the exposures and results rows and named its cause; Flagsmith skips SRM for an unkeyed option, so that row stayed informational. Through the API (`upstream/srm-p-value/verify/`), a 30/70 split read 0.614, a 50/50 split with 60% of one arm's exposures dropped read 9.4e-9, and the stock image returned null for both.

When a check fails, the cause finder names the cause from Flagsmith's own troubleshooting list, using evidence from the throwaway instance (its event names, its variations, its audience segment, the `accepted`/`rejected` it answered to each batch) and from the proxy record. It then points at the line in the diff where the pull request touches that name or call.

## Use of Flagsmith

Flagsmith is the oracle. Headcount computes no statistics. Bucketing comes from Flagsmith's identity evaluation, exposures and conversions from its ingestion endpoint and its warehouse query, and every pass or fail is a number from `GET .../experiments/{id}/exposures/` or `.../results/`. It runs the open-source release unmodified by default (the opt-in `srm` patch mounts one file, see Sample ratio), from one compose file, which a hosted service cannot hand to a CI job. Take Flagsmith out and there is nothing left to assert against.

Flagsmith features exercised in every run: self-hosted boot with Experimentation on, the Flagsmith-database warehouse connection created over the API, segments, multivariate flags with keyed variations, metrics, experiments with rollout, split and audience, the start, exposures-refresh and results-refresh actions, the SDK `$flag_exposure` and custom events, and the Admin API for `export`.

## Impact

Any team that runs a Flagsmith experiment and has end-to-end tests can add the check with one step, one committed file and a dozen lines in a test. It never holds a production key: `headcount export` runs once on a developer's machine with an admin credential that stays there, and CI only ever talks to its own throwaway instance. `headcount export --check` warns when the live experiment has drifted from the committed copy, so the check keeps testing what is actually running.

## Creativity

Flagsmith's own [sdk-spec](https://github.com/Flagsmith/sdk-spec) also boots Flagsmith in CI and seeds it through the Admin API. It tests that the SDKs behave. Headcount tests that your app, after this pull request, still produces events the engine counts for your experiment, and it reads the results endpoints, which sdk-spec does not. A longer note for the Flagsmith team is in [docs/note-for-flagsmith.md](action/docs/note-for-flagsmith.md).

## Demo video

<!-- SLOT: link to the public video once recorded. -->

## Track 03 checklist

| Checklist item | How Headcount meets it |
|---|---|
| Self-hosted Flagsmith | Every run boots a fresh open-source Flagsmith 2.295.2 and tears it down. |
| Integrations and plugins | A GitHub Action (`action.yml`) and a GitLab CI template (`gitlab/headcount.gitlab-ci.yml`). Neither has run on its hosted CI yet; the same code path runs locally (see Local mode). |
| Developer tools | A merge gate for experiment instrumentation, plus the same check from a laptop. |
| Easy for others to reuse | One step in an existing Playwright job, one committed file, a dozen lines in a test. |

## Setup in your repo

1. Export the experiment once, on your machine:

   ```sh
   export FLAGSMITH_ADMIN_TOKEN=...   # or FLAGSMITH_ADMIN_API_KEY; used here only
   npx github:ayushagarwalhere/headcount export --api https://api.flagsmith.com \
     --environment <environment key> --experiment "PayPal button at checkout"
   git add .headcount/experiment.json
   ```

2. Let your journey test act as tracers. Copy `tests/e2e/headcount.mjs` from the sample app (a few dozen lines), declare one test per tracer with `tracers()`, sign in as `tracer(t).id`, call `progress()` as the journey goes and `journal()` when it is done:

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

   Outside Headcount `tracers()` is `[1]`, so a normal test run still runs the journey once. Do not use Playwright's `repeatEach` for this: Playwright gives every repeat index its own worker process and browser, so each tracer paid a Node start and a Chromium launch (see Run time). Separate tests share a worker's browser and still get a fresh browser context each, so every tracer is still its own user. Older copies that call `tracer(testInfo)` under `repeatEach` keep working, just slower. Point `test-command` at the journey spec. Your app must read its Flagsmith URL and environment key from the environment; Headcount sets `FLAGSMITH_URL`, `FLAGSMITH_API_URL`, `FLAGSMITH_EVENTS_URL` and `FLAGSMITH_ENVIRONMENT_KEY`.

3. Add the Headcount step shown at the top. Use a `paths:` filter on the workflow so it only runs when flag or event code changes; the sample's workflow shows one.

For a service without a browser, `driver: http` repeats a journey described in `.headcount/journey.json` (see `src/http-driver.mjs`).

## Local mode

The same check from a laptop, before pushing. It is the code path the Action runs:

```sh
node bin/headcount.mjs prepare      # once: pre-migrated database image
node bin/headcount.mjs run --test-command "npx playwright test"
```

It needs Docker and Node 20+, uses ports 8300 (Flagsmith), 8301 (proxy) and whatever your app uses, prints the report in the terminal, and removes the stack when it is done. Exit codes: 0 every arm counted, 1 an arm is not counted, 2 the check could not run.

### Agent skill

[`skills/headcount-check/`](action/skills/headcount-check/SKILL.md) is an [Agent Skill](https://agentskills.io/specification) (a `SKILL.md` with `name` and `description` frontmatter, plus `scripts/` and `references/`) for coding agents such as Claude Code, Codex or Cursor. It applies when the agent has edited code that reads an experiment flag, tracks events or identifies users, or has changed `.headcount/experiment.json`, and has the agent check the branch before pushing:

1. `headcount lint --json`, then fix each finding by its rule id (the skill gives each id's meaning and fix pattern), then lint again.
2. `headcount run` when Docker is available, then read `result.json` and `summary.md`.
3. On red, apply the fix for each cause id. The agent stops and asks the person when the fix lives in Flagsmith itself (an unkeyed variation, drift between `experiment.json` and the live experiment), when `export` needs the admin credential (it never asks for the credential or stores it), when it cannot fix a cause, or when Docker is missing. It never reports green without a passing run.

`scripts/check.mjs` (no dependencies) wraps the CLI and prints a few lines per finding, each with its fix. It will not start a run when Docker is down or when a stack under Headcount's compose project is already up. `references/EXAMPLES.md` has real lint output on the sample app (the baseline, a planted fault, and the same file after the fix) and a recorded run. To install, copy the folder to `~/.claude/skills/` (Claude Code) or to your agent's skills folder (for example `.agents/skills/`). `npm test` (`test/skill.test.mjs`) checks the frontmatter against the specification and checks that every command, flag and environment variable the skill names exists in this CLI.

### Drift alerts from Flagsmith's webhook

`headcount export --check` only finds drift when someone runs it. `headcount watch` listens for Flagsmith's organisation webhook instead, so a rollout change made in the dashboard shows up as a pull request that updates `.headcount/experiment.json`:

```sh
export HEADCOUNT_WEBHOOK_SECRET=...   # the secret you give the webhook in Flagsmith
export FLAGSMITH_ADMIN_API_KEY=...    # organisation API key, for the re-export; env only
node bin/headcount.mjs watch --api https://api.flagsmith.com --environment <env key>
```

Then register the webhook under Organisation settings > Webhooks, or with `POST /api/v1/organisations/<id>/webhooks/ {"url": ..., "secret": ..., "enabled": true}`. For each delivery the receiver (`src/webhook.mjs`, `node:http` and `node:crypto`, nothing else):

1. checks `X-Flagsmith-Signature`, the hex HMAC-SHA256 of the raw body, with a constant-time compare. Unsigned and badly signed deliveries get 401, and `watch` will not start without a secret.
2. keeps `AUDIT_LOG_CREATED` entries about the experiment in the committed file: the experiment and its rollout, its metrics, its audience segments, its flag and variations. Entries for other environments, projects, experiments, metrics or segments get 200 and are dropped. A redelivered audit entry is handled once.
3. waits for a burst to settle (3 s quiet by default, `--debounce`; at most 30 s, `--max-wait`), then runs the same export code as `headcount export` for that experiment.
4. when the file would change, writes a pull request into `.headcount-watch/<branch>/` (keep it out of git): the new `.headcount/experiment.json`, `change.diff`, `pr-title.txt`, `pr-body.md` and `proposal.json`. Only the changed values are rewritten, so a hand-formatted file gets a one-line diff. The folder is named after a hash of the new file, so the same live state is prepared once.

The title reads like `Flagsmith: rollout_percentage 10 -> 25 on PayPal button at checkout`, and the body lists each changed field and the audit entries behind it. That pull request then runs through Headcount itself like any other change to the experiment file: the check boots a throwaway Flagsmith from the new file and tells you whether every arm is still counted before anyone merges it.

`--open-pr` also pushes the branch from a separate git worktree and runs `gh pr create`, skipping it when an open pull request for the same branch exists. That path is in the code and unit-tested with a fake command runner, but it has not been run against a real repository yet.

Flagsmith refuses webhook URLs on private network addresses ("URLs must not target internal or private network addresses."), so a real deployment needs a public URL or a tunnel to the receiver's port. A self-hosted instance can allow a host with `SSRF_ALLOWED_HOSTS`. A normal Headcount run leaves it unset, so Flagsmith keeps its default. The local demo sets `HEADCOUNT_SSRF_ALLOWED_HOSTS=host.docker.internal`, which loads `compose/flagsmith.webhook-demo.yml` on top of the throwaway stack.

Measured live against a throwaway Flagsmith 2.295.2 (`cd sample-app && node faults/webhook-demo.mjs`): the private-address registration was refused, the webhook to `host.docker.internal` was accepted, the unsigned and badly signed probes got 401, and a rollout PATCH from 10% to 25% (424 ms) produced one signed `AUDIT_LOG_CREATED` entry that verified, and a prepared pull request 2.1 s after the PATCH. Three PATCHes back to back (30%, 35%, 40%, 1,346 ms in all) produced three entries, one export and one pull request (`10 -> 40`). A PATCH that set the same 40% again produced no audit entry, so nothing was delivered. Those deliveries, with timestamps and the environment key replaced and re-signed with a fake secret, are the fixture `test/webhook.test.mjs` replays.

## GitLab

```yaml
include:
  - remote: https://raw.githubusercontent.com/ayushagarwalhere/headcount/v1/action/gitlab/headcount.gitlab-ci.yml

headcount:
  extends: .headcount
  variables:
    HEADCOUNT_TEST_COMMAND: npx playwright test tests/e2e/checkout.spec.mjs
```

The template needs a runner that allows privileged containers (for `docker:dind`). It caches the pre-migrated database image the same way the Action does. GitLab has no inline annotations, so the verdict is the job status and the summary is a job artifact. It has not been run on GitLab yet.

## Limitations

- Headcount only sees paths your tests run. The `consent-gate-germany` fault breaks identification for shoppers in Germany; the sample's tests ship to the UK, so Headcount passes it. That is the honest negative result in the table above.
- Sample ratio is informational on stock Flagsmith 2.295.2 (`srm_p_value` is null); it is a check only with `flagsmith-patches: srm` or a Flagsmith release that returns the value.
- Causes that only appear under production load (real clock skew on devices, ad blockers, buffer overflow at high volume) are out of reach of a CI run.
- The check takes minutes, not seconds; see Run time. The path filter is what keeps it off pull requests that cannot affect the experiment.
- Your tests must cooperate a little: sign in as the tracer id and append one journal line per journey.
- Tested against Flagsmith 2.295.2 only, with the Flagsmith-database warehouse.
- Linux runners only: the throwaway Flagsmith needs Docker with Linux containers.
- The Action and the GitLab template have not yet run on hosted CI. Every number above comes from local mode, which runs the same `run()` code path.

## Development

```sh
npm test    # verdict engine and cause finder, including replays of recorded Flagsmith runs
```

MIT licensed.

## What's in this repository

| Folder | What it is |
|---|---|
| [`action/`](action/) | The GitHub Action (`action.yml`), the zero-dependency CLI (`bin/headcount.mjs`), the compose files, the GitLab template, the agent skill and the tests (`cd action && npm test`) |
| [`sample-app/`](sample-app/) | The storefront Headcount checks, with its Playwright journeys, the checkout API and the planted-fault benchmark (`faults/`) |
| [`site/`](site/) | The landing page, built from recorded runs (`node site/data.mjs && node site/build.mjs`) |
| [`upstream/`](upstream/) | The sample-ratio fix for Flagsmith and the patch Headcount mounts with `flagsmith-patches: srm` |
