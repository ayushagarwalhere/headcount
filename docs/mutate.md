# Mutate: how many ways to break the experiment do your tests catch?

[Back to the README](../README.md)

The [benchmark](benchmark.md) plants faults we wrote into a sample we wrote. `headcount mutate` plants the same fault classes into your own code, runs the full check against each one, and gives you a score:

> Your tests catch K of M ways this experiment can silently break.

A mutant is a copy of your app with one small, deliberate fault at one call site: the conversion event renamed, a flush removed, the audience trait renamed. If the full check fails on it, the mutant is killed: your tests and Headcount would stop that pull request. If the check passes, the mutant survived: a pull request making that exact change would merge green and the experiment would stop counting.

```sh
node bin/headcount.mjs mutate --cwd <app> --test-command "npx playwright test"
node bin/headcount.mjs mutate --cwd <app> --driver http         # .headcount/journey.json
node bin/headcount.mjs mutate --cwd <app> --list                # find mutants, run nothing, no Docker
node bin/headcount.mjs mutate --cwd <app> --only event-rename,drop-flush --test-command "..."
```

It writes `mutate.json`, `mutate.md` (a summary for a job summary or PR comment, survivors first) and one folder per mutant with its `mutant.patch` and the run's own output, under `.run/mutate/` by default (`--out-dir` to change it). `--summary "$GITHUB_STEP_SUMMARY"` appends `mutate.md` to a job summary. Exit 0 when every mutant was killed, 1 when one survived, 2 when it could not run.

## The operators

Each operator finds its sites with the same source reader as [lint](lint.md), so mutate and lint agree on which calls are the SDK's, what a constant resolves to and which object a helper function returns. One mutant per call site.

| Operator | What it changes | Cause the check should name |
|---|---|---|
| `event-rename` | A `trackEvent` call (or an `event:` field posted to `/events`) that sends a metric event sends a near miss instead: `checkout_completed` becomes `checkoutCompleted`. Only the argument at that call changes; a shared constant stays as it is, so each call site is its own mutant. | The event name does not match the metric exactly |
| `identify-late` | `identify()` moves to the line after the experiment flag is read: within one function, or into the function that reads the flag when both are in one file. | The user is identified after the flag lookup |
| `drop-flush` | A `flushEvents()`, `flush()` or `close()` on the SDK is removed. | Events were still buffered when the app exited |
| `trait-key` | The key of a trait the audience segment matches on is renamed where the code sets it: `country` becomes `country_code`. Follows helper functions that return the traits object. | The identity is outside the rollout or the audience |
| `trait-value-case` | The value of that trait changes case where it is set: `'GB'` becomes `'gb'` for a literal; a plain variable or property is wrapped so a string is lower-cased (`typeof x === 'string' ? x.toLowerCase() : x`). | The identity is outside the rollout or the audience |
| `timestamp-seconds` | A millisecond clock read (`Date.now()`) in the `timestamp:` of a server-side event post is divided by 1000. | Event timestamps are outside the accepted window |

A site is skipped, with the reason in `mutate.md`, when it cannot be changed mechanically and safely. Some examples:

- an event name computed at run time, or a ternary of two names: one replacement would change more than the metric event,
- `identify()` that uses a local of its own function, when the flag is read in another function; a read in another file; a target function that is not `async` when the call is awaited,
- a flush that is the unbraced body of an `if`, or sits inside a larger expression (`done.then(() => flagsmith.flushEvents())`),
- a trait value computed by a call, which a case change would evaluate twice,
- a server-side read (`getExperimentFlag(flag, identity, traits)`): the identity travels with the call, so there is no `identify()` to move.

## How each mutant is run

1. Every mutant is built in memory and verified before it runs: the line diff between the original and the mutant must remove only the intended lines and add only the intended text, brackets must still balance, and a `.js`/`.mjs`/`.cjs` mutant must pass `node --check`. Its patch is written to `mutant.patch`.
2. Flagsmith boots once. Every run reuses it: each run signs up its own user and seeds its own organisation, project, environment, segment, flag and experiment, with a fresh run id and fresh tracer identities, so no run can see another's exposures or events, and Flagsmith's one-refresh-per-five-minutes limit applies per experiment.
3. The unmutated app runs first and must pass. If it does not, mutate stops: a failing baseline would make every mutant look killed.
4. Each mutant runs in its own scratch copy of the app in the system temp folder (sharing the app's `node_modules`), with `GIT_CEILING_DIRECTORIES` set so nothing it starts finds a git repository above the copy. The copy is checked to hold exactly the mutated text, then `headcount run` runs in it with the mutant's patch as the diff, so the cause finder can point at the mutated line.
5. Killed: the check failed (exit 1). The report says whether it named the cause that matches the operator. Survived: the check passed (exit 0). Error: the check could not run (exit 2); errors are listed apart and never counted as killed.

Mutants run one after another, against the one instance.

## How to read the score

A survivor is not a bug in your app. It is a change your pull request checks would let through. There are two kinds:

- **Your tests never reach that code.** The journey never calls it, or never calls it with the value that matters. Add a journey, or accept the gap knowingly.
- **The check cannot see the change.** The events still arrive another way, so Flagsmith still counts them. A removed flush whose events are sent anyway by the SDK's timer before the job looks is one: the experiment is still counted in CI, and in production a user who closes the tab before the timer fires loses them.

Killed with the wrong cause named is still killed: the pull request goes red. The report lists which cause the check named, so you can see where the cause finder's evidence was thin.

## Measured on the sample app

`node faults/mutate-live.mjs` in `sample-app/` runs `headcount mutate` once per driver, holding the lab lock, and writes `.run/mutate/<driver>/`. On the sample, mutate found 10 mutants and skipped 1 site (the checkout API reads the flag with the identity in the call, so there is no `identify()` to move). Nothing in the sample was changed for this run.

| Mutant | Site | What changed | Browser job (Playwright) | Checkout API job (HTTP driver) |
|---|---|---|---|---|
| event-rename-1 | `public/app.mjs:67` | `trackEvent` sends `checkoutCompleted` | killed, cause named | survived |
| event-rename-2 | `service/checkout-api.mjs:69` | `trackEvent` sends `checkoutCompleted` | survived | killed, cause named |
| identify-late-1 | `public/app.mjs:35` | `identify()` moves after the flag read in `openCheckout()` | killed, cause named | survived |
| drop-flush-1 | `public/app.mjs:52` | `flushEvents()` removed from `openCheckout()` | killed, no cause named | survived |
| drop-flush-2 | `public/app.mjs:69` | `flushEvents()` removed from `pay()` | killed, cause named | survived |
| drop-flush-3 | `service/checkout-api.mjs:88` | `close()` removed from the API's `stop()` | survived | survived |
| trait-key-1 | `public/lib/store.mjs:46` | trait `country` set as `country_code` | killed, cause named | survived |
| trait-value-case-1 | `public/lib/store.mjs:46` | trait `country` lower-cased | killed, cause named | survived |
| trait-key-2 | `service/checkout-api.mjs:60` | trait `country` set as `country_code` | survived | killed, cause named |
| trait-value-case-2 | `service/checkout-api.mjs:60` | trait `country` lower-cased | survived | killed, cause named |

- **Browser job: your tests catch 6 of 10.** The 4 survivors are all in the checkout API, which the Playwright journeys never call.
- **Checkout API job: your tests catch 3 of 10.** The 7 survivors are in the browser code, which the HTTP journeys never load.
- **Both jobs together** (the sample runs both on every pull request): 9 of 10 mutants are killed by at least one job.
- **The one that survives both is drop-flush-3:** with `close()` removed from the API's shutdown, the check still passes. The likely reason is that the SDK's own 10 s flush timer sends the buffered events while Headcount waits up to 12 s (`settle_ms`) for the batches to stop. In CI the events still arrive. In production, a process that exits between timer ticks loses them.
- **drop-flush-1 was killed with no cause named.** Without the flush in `openCheckout()`, shoppers who abandon at checkout (every fourth tracer) lose their exposure: Flagsmith counted 15 of 20 exposures in control and 23 of 31 in show-paypal, so the exposures check failed. The cause finder did not attribute that partial loss to a missing flush. The pull request still goes red.

Times are as mutate measured them (`timing` in `mutate.json`; "Whole run" is boot to teardown), on one laptop (win32, 12 logical CPUs, 16 GB RAM, shared with a second Flagsmith stack and other workloads at the time, Playwright workers 2):

| Run | Flagsmith boot (once) | Baseline | Each mutant | Whole run |
|---|--:|--:|--:|--:|
| Checkout API job, 10 mutants | 1 min 03 s | 39.2 s | 27.8 s to 31.4 s | 432.1 s |
| Browser job, 10 mutants | 3 min 11 s | 4 min 44 s | 3 min 19 s to 7 min 40 s | 2869.2 s |
| Browser job, rerun of 2 mutants | 21.7 s | 3 min 30 s | 1 min 51 s and 3 min 22 s | 567.4 s |

In the 10-mutant browser run, two mutants (event-rename-1 and drop-flush-2) ended as errors, not verdicts: a request to the shared Flagsmith failed with `fetch failed (UND_ERR_SOCKET)` while the machine was under heavy load (Flagsmith itself took 3 min 11 s to boot that time). They were not counted. Mutate now retries a run that fails that way, up to twice, after Flagsmith passes its health check again, and records each retry in the report. The two were then run again with `--ids event-rename-1,drop-flush-2`, and both were killed with the cause named. The browser row in the table combines those two runs. An earlier checkout API run gave the same verdicts for the 9 mutants it completed (its tenth ended in the same socket error).

The browser path on this laptop was much slower during these runs than in the [benchmark](benchmark.md) (a 4 min 44 s baseline against 56 s there). The checkout API path was close to its benchmark time.

## Limits

- Only the six operators above. A fault outside them (a consent gate, a wrong flag name, events sent to the wrong environment) is not planted, so a full score is not proof your experiment cannot break.
- Sites are found by reading JavaScript and TypeScript only, with lint's reader. A name or trait set where lint cannot read it is not mutated, and is not counted in M.
- One mutant per call site. Two sites that only break the experiment together are not tried.
- TypeScript mutants are not syntax-checked before they run; a mutant that fails to build makes the run exit 2, which is reported as an error, not a kill.
- The copy shares the app's `node_modules`. An app whose dependencies live above its folder (a monorepo root) may not resolve them from the temp copy.
- Mutants run sequentially, so the time grows with the number of sites: about one full check per mutant, minus the boot.
