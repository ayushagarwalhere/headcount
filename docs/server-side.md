# Server-side SDK and local evaluation

[Back to the README](../README.md)

A tracer is a test user Headcount creates, one per run of the journey (`hc-<run>-<n>`). An arm is one variant of the experiment. "Local evaluation" means the server SDK downloads the environment's flag rules (the environment document) and decides each user's variant itself, with no call to Flagsmith per user.

## Why boot Flagsmith when lint catches nine

"Lint catches all nine, so why boot Flagsmith?" Because the nine were written alongside the rules. Four more planted pull requests repeat four of those causes in shapes that leave nothing a static reader can see. Lint is clean on all four (exit 0, no findings, with or without the diff), and only a live run catches them:

| Planted pull request | Cause | Why the source looks fine |
|---|---|---|
| [`server-event-names-from-config`](https://github.com/ayushagarwalhere/headcount/pull/10) | Event name | The checkout API reads its event name from `service/events.json` (`checkout.completed`). The name only exists at run time, and the browser still sends `checkout_completed`, so lint sees the metric event being sent. |
| [`server-close-in-exit-hook`](https://github.com/ayushagarwalhere/headcount/pull/11) | Not flushed | `close()` is still there, but now sits in `process.on('exit')` with a five-minute flush interval. Exit handlers can't wait for a promise, and a SIGTERM (or a Windows kill) never raises `exit`, so the buffer dies with the process. |
| [`server-country-lowercase`](https://github.com/ayushagarwalhere/headcount/pull/12) | Outside the audience | The `country` trait is still set, just as `gb`. The segment's `IN` condition (`GB,US,DE`) is case-sensitive, both in the SDK's local engine and on the server. |
| [`identify-on-first-order`](https://github.com/ayushagarwalhere/headcount/pull/13) | Identified late | `identify()` moved into `lib/session.mjs` and now runs when the order is placed, after a different function has read the flag. Lint only compares call order within one function. |

## The checkout API

The three `server-` faults run through the sample's checkout API, [`sample-app/service/checkout-api.mjs`](../sample-app/service/checkout-api.mjs), and Headcount's HTTP driver (`--driver http`, see [`action/src/http-driver.mjs`](../action/src/http-driver.mjs)). That API uses `@flagsmith/nodejs` 9.5.0 with a server-side key and local evaluation (`enableLocalEvaluation`, environment document refreshed every 60 s). It decides each shopper's payment methods from `paypal_button` and tracks `checkout_completed` server-side, and SIGTERM/SIGINT call `close()`. Headcount's seed now creates a server-side key on the throwaway environment (`POST /environments/{key}/api-keys/`) and passes it to the app as `FLAGSMITH_SERVER_KEY`, next to `FLAGSMITH_ENVIRONMENT_KEY`.

In this repository's own CI the checkout API runs as its own job, next to the browser job.

## How exposures work with local evaluation

In SDK 9.5.0 source, `getExperimentFlag()` evaluates through `getIdentityFlags()`, which reads the environment document when local evaluation is on. It then buffers a `$flag_exposure` event if the flag is enabled, `experiment.in_experiment` is true and the variant is set. The experiment travels inside the document as a segment override (`experiment-<id>-rollout`, the rollout as a percentage split plus the audience) whose feature state carries `metadata.experiment`. So enrolment is decided locally, with no HTTP call, and the exposure goes out through the event processor like any other event.

Verified live against the pinned 2.295.2 stack (probe kept out of the repo): 40 identities evaluated locally and remotely agreed on all 40 variants. The local client fetched the environment document once, made 0 identity lookups and posted 1 event batch. The 30 enrolled identities (GB) came back from Flagsmith's own exposures endpoint as control 11 and show-paypal 19, matching what was evaluated. The 23 conversions showed up as results `n`/`sum` of 11/8 and 19/15. The 5 `gb` and 5 `IN` identities were not enrolled, locally or remotely, and recorded nothing.

Two things only a running SDK shows: `environmentRefreshIntervalSeconds: 0` does not turn the refresh off in 9.5.0 (`0 || 60`, unit-tested), and events tracked after `close()` are dropped.

A stale environment document (refresh off, experiment started after the deploy) is a real production fault. Neither check reaches it in CI, though: Headcount starts the service after the experiment starts, so the first document the service fetches already has the experiment. It is not in the benchmark.

With local evaluation the proxy sees no identity lookups, so the cause finder reads enrolment from the events. Tracers that converted under their own identity but sent no exposure, from an app that read the environment document, are named "outside the rollout or the audience".

## Measured

From the tables in [benchmark.md](benchmark.md) and [lint.md](lint.md): the full run failed all four pull requests and named the planted cause on all four, at 30 s to 44 s boot to verdict. Lint failed 0 of the 4 (clean, exit 0) and still failed all 9 of the first set. Across all 13: the full run caught 13, lint caught 9, the stock unit tests caught 0.

The HTTP baseline (52 tracers against the locally evaluating checkout API) passes: Flagsmith counted 20 of 20 control and 32 of 32 show-paypal exposures and 17 of 17 and 22 of 22 conversions. The proxy record shows 1 environment-document fetch and 0 identity lookups.

Lint is the second it costs to catch the shapes that leave a mark. The full run is there for the ones that don't. Run them yourself, in `sample-app/`:

```sh
node faults/bench.mjs --only unchanged-http,server-event-names-from-config,server-close-in-exit-hook,server-country-lowercase,identify-on-first-order
node faults/lint-bench.mjs
```

For a service of your own without a browser, `driver: http` repeats a journey described in `.headcount/journey.json`.
