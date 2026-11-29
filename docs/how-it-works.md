# How Headcount works

[Back to the README](../README.md)

Headcount boots stock open-source Flagsmith inside the CI job, copies your running experiment into it, drives your app's own end-to-end tests through every variant (arm), and fails the pull request when Flagsmith's own exposures and results endpoints stop counting a variant.

Words used on this page:

- **Tracer**: a test user Headcount creates, one per run of your journey test. Its id is `hc-<run>-<n>`.
- **Arm** or **variant**: one side of the experiment, such as `control` or `show-paypal`.
- **Exposure**: Flagsmith recording that a user was shown a variant.
- **Warehouse**: where Flagsmith stores events for experiment results. Headcount uses the built-in "Flagsmith database" warehouse.

## What you add

To a repo that already runs Playwright in CI:

- one step in that job,
- one committed file, `.headcount/experiment.json`, written once by `headcount export`,
- about a dozen lines in your journey test so each repetition signs in as a tracer and records what it did,
- your app reading its Flagsmith URL and environment key from environment variables (most already do).

Step-by-step setup: [setup.md](setup.md).

## The flow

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

A fifth, optional check compares the split itself. See [sample-ratio.md](sample-ratio.md).

## The cause finder

When a check fails, the cause finder names the cause from Flagsmith's own troubleshooting list, using evidence from the throwaway instance (its event names, its variations, its audience segment, the `accepted`/`rejected` it answered to each batch) and from the proxy record. It then points at the line in the diff where the pull request touches that name or call.

## What a red check looks like

This is the top of the job summary Headcount wrote for the `paypal-only-event-name` pull request in the sample app, which sends `checkoutCompleted` from the PayPal button only (52 synthetic tracer identities; produced by `node faults/bench.mjs --only paypal-only-event-name`):

> **Headcount: this pull request breaks the experiment**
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

Flagsmith's own dashboard for the same fault: [dashboard-screenshot.md](dashboard-screenshot.md).

## Use of Flagsmith

Flagsmith is the oracle. Headcount computes no statistics. Bucketing comes from Flagsmith's identity evaluation, exposures and conversions from its ingestion endpoint and its warehouse query, and every pass or fail is a number from `GET .../experiments/{id}/exposures/` or `.../results/`. It runs the open-source release unmodified by default (the opt-in `srm` patch mounts one file, see [sample-ratio.md](sample-ratio.md)), from one compose file, which a hosted service cannot hand to a CI job. Take Flagsmith out and there is nothing left to assert against.

Flagsmith features exercised in every run: self-hosted boot with Experimentation on, the Flagsmith-database warehouse connection created over the API, segments, multivariate flags with keyed variations, metrics, experiments with rollout, split and audience, the start, exposures-refresh and results-refresh actions, the SDK `$flag_exposure` and custom events, and the Admin API for `export`.

## Impact

Any team that runs a Flagsmith experiment and has end-to-end tests can add the check with one step, one committed file and a dozen lines in a test. It never holds a production key: `headcount export` runs once on a developer's machine with an admin credential that stays there, and CI only ever talks to its own throwaway instance. `headcount export --check` warns when the live experiment has drifted from the committed copy, so the check keeps testing what is actually running. To get that warning without running it by hand, see [webhook.md](webhook.md).

## How it differs from sdk-spec

Flagsmith's own [sdk-spec](https://github.com/Flagsmith/sdk-spec) also boots Flagsmith in CI and seeds it through the Admin API. It tests that the SDKs behave. Headcount tests that your app, after this pull request, still produces events the engine counts for your experiment, and it reads the results endpoints, which sdk-spec does not. A longer note for the Flagsmith team is in [note-for-flagsmith.md](../action/docs/note-for-flagsmith.md).

## Flagsmith says

Next to its own verdict, Headcount prints one line with the experiment's state as the throwaway Flagsmith reports it, so the oracle speaks for itself. For the `paypal-only-event-name` bench run:

> **Flagsmith says:** running, rollout 100% on this CI instance (10% in your committed experiment). Checkout Completion: control 26 exposures, 21 converted (80.8%); show-paypal 26 exposures, 0 converted (0.0%), no chance to win yet (inference null).

Flagsmith reports a running experiment with every PayPal exposure counted and zero conversions. Its dashboard calls that "Collecting data". Headcount's check fails it, because the tests fired 18 conversions in that arm.

Where each part comes from, all read after the refresh and before teardown, with no extra request:

- **Status and rollout**: `GET .../experiments/{id}/`, its `status` and `experiment_rollout.rollout_percentage`. The CI instance raises the rollout to 100% so every tracer is enrolled. The line prints both values, labelled: what this instance has, and what your committed experiment has.
- **Exposures**: the `new_identities` in `GET .../exposures/`, summed per variant.
- **Converted and rate**: `n` and `sum` per variant in `GET .../results/` for the first metric. The rate is `sum / n`, the same division the dashboard shows.
- **Chance to win**: Flagsmith's `inference` per treatment. When it returns `lift` and `chance_to_win`, the line prints them. When it returns `null` (below its per-variant identity or conversion floor), the line says "no chance to win yet (inference null)". Flagsmith has no "winner" field, and Headcount does not make one up.

The line appears in the terminal report, at the top of the job summary, in the verdict block of `report.html` and in the pull request comment. It is stored as `flagsmith` in `result.json`, and the experiment read is saved as `experiment` in `flagsmith-responses.json`. Recorded runs re-rendered with `report/render.mjs` show it too. A record without the experiment read takes the status from `dashboardStatus` in `result.json` and the instance rollout from the run's own "Rollout raised" note (`rolloutSource: "seeded"`), and says "status not in this record" when neither is there, rather than guess. The line never changes the verdict. The code is in [`action/src/flagsmith-state.mjs`](../action/src/flagsmith-state.mjs).
