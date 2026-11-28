# sdk-spec note: ready-to-post issue (not posted)

Source: `action/docs/note-for-flagsmith.md` (kept as it is). This version is updated to match the
current engine: Count and Sum now have an upper bound from the proxy, the sample-ratio row is a
check when Flagsmith returns a number, and the SRM references point at the open upstream issue.

Suggested place: an issue on `Flagsmith/sdk-spec` (it is about how Headcount relates to that
repo), or a GitHub Discussion on `Flagsmith/flagsmith` if the team prefers. Replace
`<headcount repo URL>` before posting. Everything below the line is the issue.

Title:

    Headcount: an app-level counterpart to sdk-spec, built on the same pinned-Flagsmith-in-CI setup

---

Headcount uses the same machinery as sdk-spec. Both boot a pinned open-source Flagsmith with docker compose inside a CI job, seed it through the Admin API, and send SDK events at it. If you have read sdk-spec's workflow, Headcount's boot step will look familiar. Code: <headcount repo URL>.

The two ask different questions. sdk-spec asks whether each Flagsmith SDK behaves as specified: its feature files cover flag evaluation, `get_experiment_flag`, `track_event`, `track_exposure_event`, event delivery and shutdown, and the harness reads the delivered events back. The thing under test is the SDK, driven by a harness Flagsmith wrote.

Headcount runs on a customer's pull request and asks whether, after this change, the app still produces events that Flagsmith counts for the experiment. The thing under test is the customer's app, driven by the customer's own end-to-end tests, and the oracle is the experiment's results rather than the event log. Headcount recreates the experiment from a committed export (keyed variations, metrics, rollout split, audience segment), starts it, runs the tests as tracer identities, calls `exposures/refresh` and `results/refresh`, and fails the pull request when a number in those payloads disagrees with what the tests did.

The failures it is for are app bugs that a correct SDK delivers faithfully:

- an event renamed from `checkout_completed` to `checkoutCompleted`, which ingestion accepts and the metric never joins
- `identify()` moved after the flag read, so the exposure goes out without an identity and the conversion has nothing to attach to
- a trait renamed so the audience segment stops matching, and `in_experiment` comes back false for everyone
- a variation recreated through the API without a `key`
- an explicit `flushEvents()` removed, so events die in the buffer when the tab closes
- a server-side conversion sent with a seconds timestamp, or a batch over 2 MiB

sdk-spec passes every one of these, correctly, because the SDK did what it was told. The dashboard doesn't show them either: the experiment stays Running, and the SDKs skip or drop these events without an error.

### What Headcount reads from Flagsmith

Every assertion uses Flagsmith's own endpoints on the throwaway instance, and Headcount does no statistics of its own:

- exposures per variant from `GET .../experiments/{id}/exposures/` (`timeseries.points[].new_identities`)
- `excluded_identities` for quarantine
- per-variant `n` and `sum` per metric from `GET .../experiments/{id}/results/`
- `srm_p_value` from the same results payload, when it is a number

Two things in 2.295.2 made a CI run practical. Experiments, metrics, warehouse connections and mv-option keys can all be created over the REST API on a fresh instance with no dashboard step, and `TASK_RUN_METHOD=SYNCHRONOUSLY` computes both refreshes inside the request.

### Things we ran into

Sample ratio. For experiments created through the experiments API, `srm_p_value` is always null on 2.295.2: the first rollout zeroes the environment default's allocations, and `_expected_variant_shares` reads the split from there. That is #9128 (and the parked draft #8798). Headcount reports the null as information and asserts nothing. It also has an opt-in mode that mounts a patched `services.py` over the pinned image; with it, `srm_p_value` comes back as a number and Headcount fails the pull request below 0.001, the same threshold as the dashboard's "Sample ratio mismatch detected" caption. On a stock image nothing changes.

Quarantine. The docs say an identity served several variants is counted in its first variant. `results_query.py` excludes it instead (the `quarantined = 0` filter) and reports only `excluded_identities`. Headcount follows the code. Because the API gives only the count, Headcount names the identities by reading the events table on its throwaway instance. An endpoint or payload field listing them would remove that step.

Duplicate rows. SDKs that retry a batch after their request timeout can store the same event twice. Occurrence metrics and exposures are not affected because they count distinct identities, but Count and Sum are. Headcount checks Count and Sum against two numbers: at least what the tests fired, and at most the rows Flagsmith accepted for those tracers, which a recording proxy in front of the instance sees. A retry passes; an app that fires the event twice fails.

### If any of this belongs upstream

The parts that would fit Flagsmith's own tooling are small: the experiment export format, the seeding sequence, and the checks against the exposures and results payloads. We'd be glad to contribute them in whatever shape suits you, for example as a mode of the Flagsmith CLI or as an Action under the Flagsmith organisation.
