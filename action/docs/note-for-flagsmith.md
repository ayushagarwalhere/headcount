# Headcount and sdk-spec: how they differ

A short note for the Flagsmith team. Draft, not posted anywhere.

## The overlap

Headcount uses the same machinery as [Flagsmith/sdk-spec](https://github.com/Flagsmith/sdk-spec). Both boot a pinned open-source Flagsmith with docker compose inside a CI job, seed it through the Admin API, and send SDK events at it. If you have read sdk-spec's workflow, Headcount's boot step will look familiar.

## The difference

sdk-spec asks whether each Flagsmith SDK behaves as specified. Its feature files cover flag evaluation, `get_experiment_flag`, `track_event`, `track_exposure_event`, event delivery and shutdown, and the harness reads the delivered events back. The thing under test is the SDK, driven by a harness Flagsmith wrote.

Headcount asks a different question, on a customer's pull request: after this change, does my app still produce events that the engine counts for my experiment? The thing under test is the customer's app, driven by the customer's own end-to-end tests, and the oracle is the experiment's results, not the event log. Headcount recreates the customer's experiment from a committed export (keyed variations, metrics, rollout split, audience segment), starts it, calls `exposures/refresh` and `results/refresh`, and fails the pull request when a number in those payloads disagrees with what the tests did.

That matters because the failures we care about are app bugs that a correct SDK delivers faithfully:

- an event renamed from `checkout_completed` to `checkoutCompleted`, which ingestion accepts and the metric never joins
- `identify()` moved after the flag read, so the exposure goes out without an identity and the conversion has nothing to attach to
- a trait renamed so the audience segment stops matching, and `in_experiment` comes back false for everyone
- a variation recreated through the API without a `key`
- an explicit `flushEvents()` removed, so events die in the buffer when the tab closes
- a server-side conversion sent with a seconds timestamp, or a 2 MiB batch

sdk-spec would pass every one of these, correctly, because the SDK did what it was told. None of them shows up on the dashboard either: the experiment stays Running, and the docs say the SDKs skip events silently.

## What Headcount relies on from Flagsmith

Everything it asserts comes from Flagsmith's own endpoints on the throwaway instance:

- exposures per variant from `GET .../experiments/{id}/exposures/` (`timeseries.points[].new_identities`)
- `excluded_identities` for quarantine
- per-variant `n` and `sum` per metric from `GET .../experiments/{id}/results/`

It does no statistics of its own. Two things in the pinned release (2.295.2) made a CI run practical: experiments, metrics, warehouse connections and mv-option keys can all be created over the REST API on a fresh instance with no dashboard step, and `TASK_RUN_METHOD=SYNCHRONOUSLY` computes both refreshes inside the request.

It reports `srm_p_value` but does not assert on it. For experiments created through the experiments API the value comes back null, because the rollout resets the environment default allocations that `_expected_variant_shares` reads (see #8798), so Flagsmith cannot be the oracle for sample ratio yet.

Two smaller things we hit that you may want to look at:

- Quarantine. The docs say an identity served several variants is counted in its first variant; `results_query.py` excludes it (`quarantined = 0` filter) and reports only `excluded_identities`. Headcount follows the code. Because the API gives only the count, Headcount names the identities by reading the events table on its throwaway instance. An endpoint or payload field listing them would remove that step.
- Duplicate rows. SDKs that retry a batch after their request timeout can store the same event twice. Occurrence metrics and exposures are immune because they count distinct identities; Count and Sum are not. Headcount therefore asserts Count and Sum only against a shortfall.

## If you want it upstream

The parts that would fit Flagsmith's own tooling are small: the experiment export format, the seeding sequence, and the four checks against the exposures and results payloads. We would be glad to contribute them in whatever shape suits you, for example as a mode of the Flagsmith CLI or as a published Action under the Flagsmith organisation.
