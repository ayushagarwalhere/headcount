# Run time

[Back to the README](../README.md)

A tracer is a test user Headcount creates, one per run of the journey test. Every summary prints its own measured run time.

## On a GitHub-hosted runner

Measured on a GitHub-hosted `ubuntu-latest` runner, first run, cold cache:

| Path | Boot to verdict | Whole job |
|---|--:|--:|
| Browser | 25.8 s | about 2 min 50 s |
| Checkout API | 32.9 s | about 2 min 50 s |

The check takes minutes, not seconds. The `paths:` filter is what keeps it off pull requests that cannot affect the experiment.

## On a laptop

The numbers below come from local mode on a shared 16 GB laptop running other projects' workloads, not from a CI runner.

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

## Where the time went

The tracer protocol used Playwright's `repeatEach`, and Playwright gives every repeat index its own worker process. So each of the 52 tracers paid a fresh Node start (loading Playwright from a cloud-synced folder on this laptop) and a fresh Chromium launch, and every worker exit was another chance to hang (one earlier run logged two workers force-killed after 300 s). The sample spec now declares one test per tracer. Each test still gets a fresh browser context, so a fresh shopper, through the app's real SDK calls. Flagsmith's own part of a journey (identify to last event) measured 1.4 s median in the proxy record.

## Speed controls

Boot is bounded: the compose file overrides the image's healthcheck (20 s start period, which marked a migrating Flagsmith unhealthy) with a 600 s start period, and Headcount stops waiting at 630 s and exits 2. `HEADCOUNT_BOOT_TIMEOUT` (seconds) changes both.

The `paths:` filter in the sample workflow is the third speed control, after the pre-migrated image and synchronous tasks: on a pull request that touches no app, test or experiment file, the job does not run at all.
