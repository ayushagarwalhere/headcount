# Planted-fault benchmark

[Back to the README](../README.md)

A tracer is a test user Headcount creates, one per run of the journey test (`hc-<run>-<n>`). An arm is one variant of the experiment.

## The planted faults

The sample app, Kiln & Co., re-creates Flagsmith's own [PayPal button example](https://docs.flagsmith.com/experimentation/example-paypal-button): flag `paypal_button`, variation `show-paypal`, metric event `checkout_completed`. Each planted fault below is one small pull request; each patch is in `sample-app/faults/`.

| Pull request | Patch | What it does |
|---|---|---|
| [#1](https://github.com/ayushagarwalhere/headcount/pull/1) | `event-name-case.patch` | Renames the conversion event to camelCase. |
| [#2](https://github.com/ayushagarwalhere/headcount/pull/2) | `paypal-only-event-name.patch` | Sends `checkoutCompleted` from the PayPal button only, so one arm stops converting. |
| [#3](https://github.com/ayushagarwalhere/headcount/pull/3) | `logout-before-conversion.patch` | Signs the shopper out before the conversion is tracked. |
| [#4](https://github.com/ayushagarwalhere/headcount/pull/4) | `identify-at-checkout.patch` | Identifies the shopper after the experiment flag is read. |
| [#5](https://github.com/ayushagarwalhere/headcount/pull/5) | `variation-without-key.patch` | Re-exports the experiment after the variation lost its key. |
| [#6](https://github.com/ayushagarwalhere/headcount/pull/6) | `rename-country-trait.patch` | Renames the trait the audience segment matches on. |
| [#7](https://github.com/ayushagarwalhere/headcount/pull/7) | `drop-explicit-flush.patch` | Removes the two `flushEvents()` calls. |
| [#8](https://github.com/ayushagarwalhere/headcount/pull/8) | `server-side-conversion-seconds.patch` | Moves the conversion to the server and sends seconds instead of milliseconds. |
| [#9](https://github.com/ayushagarwalhere/headcount/pull/9) | `receipt-image-on-event.patch` | Attaches a receipt image to the conversion event. |
| [#10](https://github.com/ayushagarwalhere/headcount/pull/10) | `server-event-names-from-config.patch` | Makes the checkout API read its event name from a JSON tracking plan (`checkout.completed`). |
| [#11](https://github.com/ayushagarwalhere/headcount/pull/11) | `server-close-in-exit-hook.patch` | Moves the server SDK's `close()` into `process.on('exit')` and batches events every five minutes. |
| [#12](https://github.com/ayushagarwalhere/headcount/pull/12) | `server-country-lowercase.patch` | Lower-cases the country code the checkout API passes as the `country` trait. |
| [#13](https://github.com/ayushagarwalhere/headcount/pull/13) | `identify-on-first-order.patch` | Moves `identify()` into `lib/session.mjs`, called when the order is placed. |
| [#14](https://github.com/ayushagarwalhere/headcount/pull/14) | `consent-gate-germany.patch` | Skips `identify()` for shoppers in Germany. Headcount passes this one, on purpose; see Limitations in the [README](../README.md#limitations). |

## Results

One planted pull request per cause in Flagsmith's troubleshooting list, plus a second event-name case where only one arm renames the event, and one that Headcount is not expected to catch. Four more repeat four of those causes in shapes static analysis cannot see; three of them run on the server-side checkout API with local evaluation (see [server-side.md](server-side.md)). "Stock pipeline" is the sample app's unit tests plus the experiment status Flagsmith's dashboard showed during the same run.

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

## Method

Produced by `node faults/bench.mjs` with synthetic tracer identities (`hc-<run>-<n>`) against a throwaway open-source Flagsmith 2.295.2 per case. Speed settings: pre-migrated image, synchronous tasks; Playwright workers: 2. Machine: win32 10.0.26300, 12 logical CPUs, 16 GB RAM, shared with other workloads. Times are boot to verdict on that machine, not on a CI runner. Hosted-runner times are in [run-time.md](run-time.md).

Rows re-run with the current engine: both baselines, the four lint-blind faults, event-name-case and identify-at-checkout (same verdicts and causes as before). The other eight rows (seven faults and the consent-gate negative) come from the earlier recorded run of the same patches. Those patches touch only the browser path, which has not changed since. The engine has changed: the seed now also creates a server key. The Lint column is `node faults/lint-bench.mjs` on the same patch; its own timings and method are in [lint.md](lint.md).

Run `node faults/bench.mjs` in `sample-app/` to regenerate this table locally; it writes `sample-app/.run/bench/results.md`, which stays out of git.
