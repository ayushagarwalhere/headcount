# Headcount

**A unit test for your production experiment.** On every pull request, Headcount boots a real, throwaway Flagsmith in CI, runs your app's own tests against the change, and lets Flagsmith's own counts decide the merge. It is not a feature-flag linter or a CI wrapper: a real Flagsmith instance evaluates the change and becomes the merge oracle. When the change makes your experiment stop counting users, the pull request fails and names the line.

> A coding agent, asked to apply a camelCase style guide, renamed `checkout_completed`. The unit tests passed, 21 of 21. Headcount didn't: [pull request #16](https://github.com/ayushagarwalhere/headcount/pull/16), [how we ran it](docs/agent-run.md).

![Left: Flagsmith's own dashboard for the experiment says Running, with show-paypal at 0.0%. Right: Headcount's check on the same pull request is red and names sample-app/public/app.mjs line 68.](docs/hero.png)

On [pull request #2](https://github.com/ayushagarwalhere/headcount/pull/2) ([its Actions run](https://github.com/ayushagarwalhere/headcount/actions/runs/46169785663)) the app's unit tests pass and Flagsmith's dashboard still says Running. Headcount's check says **every show-paypal conversion in the run went uncounted: 0 of 25**, and names the line that did it.

**A check that fixes.** On [pull request #15](https://github.com/ayushagarwalhere/headcount/pull/15), a refactor moved event names into one module and wrote `checkoutCompleted`. Headcount went red, posted a one-click suggestion on the exact line, the suggestion was committed, and the check went green.

| Red, with the line named | One-click suggestion | Green after the fix |
|---|---|---|
| ![Run failed on both jobs](docs/loop-1-red.png) | ![Suggested change on events.mjs line 4](docs/loop-2-suggestion.png) | ![Run passed after the suggestion was applied](docs/loop-3-green.png) |


Give it your traffic and it sizes the loss. With the sample's assumed 84,000 users a week reaching the flag, that is **about 4,200 show-paypal users a week (about 600 a day)** whose conversions Flagsmith would not count (10% rollout x 50% split x 100% lost; [docs/impact.md](docs/impact.md)).

The PR comment states the loss in users a week, so a product manager can read the result without reading the code. The real cost is the decision, not the count. In that run Flagsmith itself reported **show-paypal converting at 0.0% against control at 70.0%** (test users, so the rates are synthetic, but the zero is real). A team reading that result does not wait longer; it ships control and drops PayPal, whatever PayPal actually does.

**On code we didn't write:** we ran `headcount lint` on 18 public repos that use Flagsmith. It found 11 real problems, every one in Flagsmith's own dashboard: 9 tracked events and 2 experiment exposures that are never flushed, so some are lost when the tab closes. Reported as [Flagsmith issue #9184](https://github.com/Flagsmith/flagsmith/issues/9184), with a fix: [pull request #9191](https://github.com/Flagsmith/flagsmith/pull/9191). 15 of the 18 repos came back clean, with 2 false positives. [docs/real-world.md](docs/real-world.md)

**CI never receives a production Flagsmith key.** You run `headcount export` once on your machine and commit `.headcount/experiment.json`, which holds no keys; CI only talks to the throwaway Flagsmith it boots itself.

**Who it is for.** Any team running a Flagsmith experiment. Developers get the broken line and a one-click fix on the pull request; product managers read the loss in users a week in the same comment; nobody has to open Flagsmith to find out. Adopting it costs one CI step and one committed file, and CI never holds a production key.

**On npm as [headcount-ci](https://www.npmjs.com/package/headcount-ci).** **Set it up in one command:** `npx headcount-ci init` at your repository root. It writes the workflow, copies the tracer helper next to your Playwright spec, and prints the export command and what is left (`--lint-only` for the no-Docker tier, `--dry-run` to preview). It never overwrites a file without `--yes`, and the Flagsmith admin key stays on your machine. [docs/setup.md](docs/setup.md#quick-start-headcount-init)

**Two tiers.**
- **Every Flagsmith user:** `npx headcount-ci lint` reads your code in about a second (the first run fetches the package in a few seconds): no tests, no Docker, no Flagsmith. It catches 9 of 13 planted faults with your experiment export, 5 of 13 without. [docs/lint-quickstart.md](docs/lint-quickstart.md)
- **Teams with end-to-end tests:** the full check boots real Flagsmith in CI, catches 13 of 13 and names the line. It needs tests that drive your app: Playwright journeys for a browser app, or a short HTTP journey file for a server-side one ([docs/server-side.md](docs/server-side.md)). Teams without either get the lint tier only. The full check needs a **Linux runner with Docker** (GitHub's `ubuntu-latest` works); that is a real constraint of booting Flagsmith in CI.

**Live vs recorded evidence.**
- **Live on GitHub, open them now:** the 16 pull requests here and their checks, [headcount-example](https://github.com/ayushagarwalhere/headcount-example) and its code scanning alert, the hosted runner times (boot to verdict 25.8 s and 32.9 s), and the posts on Flagsmith's repository.
- **Recorded locally, re-runnable:** the 13-fault benchmark table, the lint benchmark, the mutation score and the laptop run times. Each comes from a script in `sample-app/faults/` that you can run again (`node faults/bench.mjs`); the records themselves are not committed.

## Try it yourself: 14 live pull requests

Each open pull request in this repository plants one small fault in a sample shop. Open one and look at its checks. The sample app's unit tests stay green on every one.

| PR | What the change does | What goes red |
|---|---|---|
| [#1](https://github.com/ayushagarwalhere/headcount/pull/1) | Renames the conversion event to camelCase | Both jobs |
| [#2](https://github.com/ayushagarwalhere/headcount/pull/2) | Sends `checkoutCompleted` from the PayPal button only, so one variant stops converting | Browser job |
| [#3](https://github.com/ayushagarwalhere/headcount/pull/3) | Signs the shopper out before the conversion is tracked | Browser job |
| [#4](https://github.com/ayushagarwalhere/headcount/pull/4) | Identifies the shopper after the experiment flag is read | Browser job |
| [#5](https://github.com/ayushagarwalhere/headcount/pull/5) | Re-exports the experiment after the variation lost its key | Both jobs |
| [#6](https://github.com/ayushagarwalhere/headcount/pull/6) | Renames the `country` trait the audience segment matches on | Browser job |
| [#7](https://github.com/ayushagarwalhere/headcount/pull/7) | Removes the two `flushEvents()` calls | Browser job |
| [#8](https://github.com/ayushagarwalhere/headcount/pull/8) | Moves the conversion to the server and sends seconds instead of milliseconds | Browser job |
| [#9](https://github.com/ayushagarwalhere/headcount/pull/9) | Attaches a receipt image to the conversion event | Browser job |
| [#10](https://github.com/ayushagarwalhere/headcount/pull/10) | Makes the checkout API read its event name from a JSON tracking plan (`checkout.completed`) | Checkout API job |
| [#11](https://github.com/ayushagarwalhere/headcount/pull/11) | Moves the server SDK's `close()` into `process.on('exit')` and batches events every five minutes | Checkout API job |
| [#12](https://github.com/ayushagarwalhere/headcount/pull/12) | Lower-cases the country code the checkout API passes as the `country` trait | Checkout API job |
| [#13](https://github.com/ayushagarwalhere/headcount/pull/13) | Moves `identify()` into `lib/session.mjs`, called when the order is placed | Browser job |
| [#14](https://github.com/ayushagarwalhere/headcount/pull/14) | Skips `identify()` for shoppers in Germany | Nothing. It passes on purpose (see Limitations) |

The sample app, Kiln & Co., re-creates Flagsmith's own [PayPal button example](https://docs.flagsmith.com/experimentation/example-paypal-button). The patches are in `sample-app/faults/`.

**What only Headcount does:** names the broken line in your diff, suggests the fix, and keeps the experiment and the code in step both ways (a rollout changed in Flagsmith's dashboard becomes a pull request through `headcount watch`, [docs/webhook.md](docs/webhook.md)).

## Flagsmith at the core

Headcount is built on Flagsmith's own features, and every verdict is a number a real Flagsmith instance returned.

| Flagsmith feature | Where Headcount uses it | Evidence |
|---|---|---|
| Self-hosted open-source Flagsmith, pinned release 2.295.2, booted per run | [action/compose/flagsmith.yml](action/compose/flagsmith.yml), [action/src/boot.mjs](action/src/boot.mjs) | [Actions run for PR #2](https://github.com/ayushagarwalhere/headcount/actions/runs/46169785663) |
| Experimentation: experiment with rollout, split and audience, created and started via the Admin API | [action/src/seed.mjs](action/src/seed.mjs), [action/src/flagsmith.mjs](action/src/flagsmith.mjs) | [sample-app/.headcount/experiment.json](sample-app/.headcount/experiment.json) |
| Multivariate flag with keyed variations (mv-options) | [action/src/seed.mjs](action/src/seed.mjs), [action/src/run.mjs](action/src/run.mjs) | [PR #5](https://github.com/ayushagarwalhere/headcount/pull/5) (variation lost its key) |
| Segments and identity traits (audience on `country`) | [action/src/seed.mjs](action/src/seed.mjs), [sample-app/public/app.mjs](sample-app/public/app.mjs) | [PR #6](https://github.com/ayushagarwalhere/headcount/pull/6) (trait renamed) |
| Committed rollout percentage and split, for impact in users | [action/src/impact.mjs](action/src/impact.mjs) | [docs/impact.md](docs/impact.md) |
| Identities and remote evaluation (client SDK `identify()`, `getExperimentFlag()`) | [sample-app/public/app.mjs](sample-app/public/app.mjs) | [PR #4](https://github.com/ayushagarwalhere/headcount/pull/4) (identified after the flag read) |
| Server-side SDK, local evaluation from the environment document (`ser.` key created via API) | [sample-app/service/checkout-api.mjs](sample-app/service/checkout-api.mjs), [action/src/seed.mjs](action/src/seed.mjs) | [PR #12](https://github.com/ayushagarwalhere/headcount/pull/12), [docs/server-side.md](docs/server-side.md) |
| Event tracking: `trackEvent()`, `$flag_exposure`, `flushEvents()` | [sample-app/public/app.mjs](sample-app/public/app.mjs), [action/src/proxy.mjs](action/src/proxy.mjs) | [PR #2](https://github.com/ayushagarwalhere/headcount/pull/2), [PR #7](https://github.com/ayushagarwalhere/headcount/pull/7) |
| Metrics and the Flagsmith-database warehouse connection, created via API | [action/src/seed.mjs](action/src/seed.mjs), [action/src/run.mjs](action/src/run.mjs) | [PR #1](https://github.com/ayushagarwalhere/headcount/pull/1) (event renamed) |
| Exposures and results endpoints (+ refresh) as the oracle | [action/src/run.mjs](action/src/run.mjs), [action/src/verdict.mjs](action/src/verdict.mjs) | [action/test/fixtures/paypal-only-event-name.json](action/test/fixtures/paypal-only-event-name.json) |
| Sample ratio (`srm_p_value`) and the upstream fix | [action/src/verdict.mjs](action/src/verdict.mjs), [action/compose/flagsmith.srm-patch.yml](action/compose/flagsmith.srm-patch.yml) | [upstream/srm-p-value/evidence/e2e-patched.json](upstream/srm-p-value/evidence/e2e-patched.json), [offered on #9128](https://github.com/Flagsmith/flagsmith/issues/9128#issuecomment-7254077868) |
| Organisation webhook, `AUDIT_LOG_CREATED` with HMAC signature (`headcount watch`) | [action/src/webhook.mjs](action/src/webhook.mjs) | [action/test/fixtures/webhook/rollout-drift.json](action/test/fixtures/webhook/rollout-drift.json) |
| The dashboard's experiment results page | [action/src/dashboard-shot.mjs](action/src/dashboard-shot.mjs) | [action/docs/flagsmith-results-paypal-only-event-name.png](action/docs/flagsmith-results-paypal-only-event-name.png) |
| Admin API export (`headcount export`, `export --check`) | [action/src/export.mjs](action/src/export.mjs) | [sample-app/.headcount/experiment.json](sample-app/.headcount/experiment.json) |

Take Flagsmith out and there is nothing left to check.

## Why

Broken experiment data is common, even at Microsoft: "At Microsoft, a recent analysis showed that about 6% of A/B tests have an SRM" (a sample ratio mismatch: the variants did not get the share of users they should, so the result is skewed). At LinkedIn, "about 10% of their zoomed-in A/B tests ... used to suffer from this bias." Source: Microsoft Research, [Diagnosing Sample Ratio Mismatch in A/B Testing](https://www.microsoft.com/en-us/research/group/experimentation-platform-exp/articles/diagnosing-sample-ratio-mismatch-in-a-b-testing/), citing Fabijan et al., KDD 2019. Headcount has a sample-ratio check too ([docs/sample-ratio.md](docs/sample-ratio.md)); most of what it catches is the step before: events and exposures that never arrive at all.

Flagsmith is an open-source feature flag service. Its experiments split users into variants (arms) and count who converts in each one. A small code change can quietly break that count: rename the event `checkout_completed` to `checkoutCompleted`, or identify the user one line too late. Nothing throws. Flagsmith's docs say so: "The SDKs skip events silently rather than throw." The experiment page still says Running, and a week of traffic is lost before anyone looks.

Headcount catches this before merge. You add one step to your CI workflow. It starts a throwaway copy of real Flagsmith inside the job, runs your own end-to-end tests against it, and asks Flagsmith what it counted.

## Does it work

We planted 13 faults in a sample shop. Each one is a small pull request with a cause from Flagsmith's own troubleshooting list.

| What checked the pull request | Faults caught, of 13 |
|---|--:|
| Stock pipeline (the app's unit tests plus Flagsmith's dashboard) | 0 |
| Headcount lint (reads the code only, no Flagsmith) | 9 |
| Headcount full run | 13, and named the cause on all 13 |

The same 13 went red on GitHub's own runners, each naming its planted cause: the pull requests above.

One more planted fault passes, on purpose. `consent-gate-germany` breaks only shoppers in Germany, and the sample's tests only ship to GB, so the broken code never runs in CI. Full results and method: [docs/benchmark.md](docs/benchmark.md).

## Add it to your repo

It works from another repository with one step. [headcount-example](https://github.com/ayushagarwalhere/headcount-example) (a GitHub template: "Use this template" gives you a working setup) is just the shop, a plain README and a workflow whose only Headcount line is `uses: ayushagarwalhere/headcount/action@v1`. Its [pull request #1](https://github.com/ayushagarwalhere/headcount-example/pull/1) renames the event to camelCase: unit tests pass, Headcount fails it ([the run](https://github.com/ayushagarwalhere/headcount-example/actions/runs/46264986487)), names `public/lib/store.mjs` line 5 and suggests the fix.

Lint findings also go into GitHub's own code scanning as SARIF, so they appear where teams already look. On the same pull request, GitHub's security bot shows the finding under the changed line ([workflow](https://github.com/ayushagarwalhere/headcount-example/blob/main/.github/workflows/headcount-lint.yml)):

![GitHub code scanning on headcount-example pull request #1: headcount-lint, A metric event is never sent, Error, under public/lib/store.mjs line 5](docs/code-scanning.png)

If your repo already runs Playwright in CI, the last step below is the only new one. It needs a Linux runner with Docker (`ubuntu-latest`).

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

You also commit one file, `.headcount/experiment.json`, written once by `headcount export` on your machine. Your journey test gets about a dozen lines so each run signs in as a test user. Your app must read its Flagsmith URL and environment key from environment variables, as most already do. Full steps and every input: [docs/setup.md](docs/setup.md).

Live page with every recorded run: [ayushagarwalhere.github.io/headcount](https://ayushagarwalhere.github.io/headcount/).

## Details

### How long it takes

On a GitHub-hosted `ubuntu-latest` runner, first run with a cold cache, boot to verdict took 25.8 s on the browser path and 32.9 s on the checkout API path. The whole job took about 2 min 50 s each. Across the 28 jobs on the 14 fault pull requests it took 1 min 27 s to 2 min 53 s. The copy-paste workflow in `sample-app/.github/workflows/` adds a `paths:` filter, so the job skips pull requests that touch no app, test or experiment file. Laptop measurements: [docs/run-time.md](docs/run-time.md).

### How it works

```mermaid
flowchart LR
  T[Your e2e tests, as test users] --> A[Your app with the real SDK]
  A --> F[Throwaway Flagsmith]
  F --> V[Compare counts with what the tests did]
  V --> O[PR check: green, or red with the cause]
```

1. Boot open-source Flagsmith 2.295.2 and its database from one Docker Compose file.
2. Copy your experiment in from `.headcount/experiment.json`.
3. Run your own end-to-end tests. Each run signs in as a fresh test user Headcount creates, at least 15 per variant.
4. Ask Flagsmith what it counted: exposures (who saw each variant) and results (who converted).
5. Compare those numbers with what the tests did. When a variant comes up short, fail the check and name the cause, with the file and line in the diff.

The four checks, the cause finder and a full red job summary: [docs/how-it-works.md](docs/how-it-works.md).

### What Flagsmith's own page shows

![Flagsmith's dashboard for the PayPal experiment during the red run: status Running, 52 users enrolled, control 26 exposures at 80.8%, show-paypal 26 exposures at 0.0%](action/docs/flagsmith-results-paypal-only-event-name.png)

*Flagsmith's own results page for a broken pull request: still "Running" and "Collecting data", with one variant at 0.0%. Headcount's check on the same pull request is red and names the renamed event.*

### More

- **One-click fixes**: when the cause is an exact edit of a line the pull request added (an event name, a trait key or its case, a timestamp in seconds), Headcount comments a suggestion block on that line. Needs `permissions: pull-requests: write`. [docs/suggestions.md](docs/suggestions.md)
- **Impact in users**: set `weekly-traffic` and a red check also says about how many users a week each failing variant would leave uncounted, from the committed rollout and split. [docs/impact.md](docs/impact.md)
- **Mutation score**: `headcount mutate` plants the known fault classes into your own code, one call site at a time, and runs the full check on each. On the sample: the browser job catches 6 of 10, the checkout API job 3 of 10, both jobs together 9 of 10. A removed server `close()` passes both. [docs/mutate.md](docs/mutate.md)
- **Verdict in the pull request**: one comment per job with the cause linked to its line, the impact and the counts, edited in place on every run, plus a "Flagsmith says" line quoting Flagsmith's own view of the experiment. [docs/pr-comment.md](docs/pr-comment.md)
- **MCP server**: `headcount mcp` gives coding agents `lint`, `explain_experiment`, `check`, `suggest_fix` and `mutate`, so an agent checks its own edit before it pushes. [docs/mcp.md](docs/mcp.md)
- **Lint on code we did not write**: 18 public repos that use the Flagsmith SDK, at pinned commits: 11 real findings, 2 false positives. All 11 are in Flagsmith's own dashboard: tracked events and experiment exposures that are never flushed. [docs/real-world.md](docs/real-world.md)
- **Experiment health badge**: [docs/badge.md](docs/badge.md)
- **Lint pre-check**: reads the code in under a second, before Flagsmith boots. Caught 9 of 13; the other 4 leave no mark in the source. [docs/lint.md](docs/lint.md)
- **Server-side SDK with local evaluation**: driven over HTTP (`driver: http`), as the sample's checkout API does. [docs/server-side.md](docs/server-side.md)
- **Flagsmith's results page in the report**, captured after the verdict; it never changes the verdict. [docs/dashboard-screenshot.md](docs/dashboard-screenshot.md)
- **Drift alerts**: `headcount watch` listens to Flagsmith's webhook and prepares a pull request when the live experiment changes. [docs/webhook.md](docs/webhook.md)
- **Sample-ratio check**: printed on stock Flagsmith, which returns no value; enforced with `flagsmith-patches: srm`. [docs/sample-ratio.md](docs/sample-ratio.md)
- **Agent skill**: a coding agent runs lint and a full check before it pushes. [docs/agent-skill.md](docs/agent-skill.md)
- **Local mode**: the same check from a laptop, with Docker and Node 20+. [docs/local-mode.md](docs/local-mode.md)
- **GitLab template** (not yet run on hosted GitLab). [docs/gitlab.md](docs/gitlab.md)

## For the judges

**Use of Flagsmith.** Flagsmith is the oracle. Headcount computes no statistics: every pass or fail is a number from Flagsmith's own exposures and results endpoints, on the open-source release, unmodified by default. Take Flagsmith out and there is nothing left to check against.

**Impact.** Without Headcount, an experiment that stops counting one variant keeps saying "Running" and quietly reports a wrong or empty result; a team can run it for weeks and then ship on bad data. Every Flagsmith user can run the lint tier with nothing to set up. Teams with end-to-end tests get the full check, which caught 13 of 13 planted faults where the unit tests and the dashboard caught 0, and lint found 11 real unflushed events and exposures in Flagsmith's own dashboard ([#9184](https://github.com/Flagsmith/flagsmith/issues/9184)). CI never holds a production key: it only talks to its own throwaway instance.

**Creativity.** Flagsmith's [sdk-spec](https://github.com/Flagsmith/sdk-spec) also boots Flagsmith in CI, to test that the SDKs behave. Headcount tests that your app, after this pull request, still produces events Flagsmith counts, and it reads the results endpoints, which sdk-spec does not. A note for the Flagsmith team: [action/docs/note-for-flagsmith.md](action/docs/note-for-flagsmith.md).

**Demo video.** Video: link coming. <!-- SLOT: link to the public video once recorded. -->

| Track 03 checklist item | How Headcount meets it |
|---|---|
| Self-hosted Flagsmith | Every run boots a fresh open-source Flagsmith 2.295.2 and tears it down. |
| Integrations and plugins | A GitHub Action (`action/action.yml`) that runs on hosted CI in this repo ([Actions](https://github.com/ayushagarwalhere/headcount/actions)). A GitLab CI template (`action/gitlab/headcount.gitlab-ci.yml`) that has not run on hosted GitLab yet. |
| Developer tools | A merge gate for experiment instrumentation, plus the same check from a laptop. |
| Easy for others to reuse | One step in an existing Playwright job, one committed file, a dozen lines in a test. |

**Shared with the Flagsmith team.** [Show and tell discussion](https://github.com/Flagsmith/flagsmith/discussions/9182), [the sample-ratio fix offered on #9128](https://github.com/Flagsmith/flagsmith/issues/9128#issuecomment-7254077868), and [a docs pull request](https://github.com/Flagsmith/flagsmith/pull/9183) adding a "catch this in CI" tip to the experiment troubleshooting page. Headcount's lint also found tracked events and exposures that Flagsmith's own dashboard never flushes: [issue #9184](https://github.com/Flagsmith/flagsmith/issues/9184), and a fix for it, [pull request #9191](https://github.com/Flagsmith/flagsmith/pull/9191).

## Limitations

- Headcount only sees paths your tests run. That is why `consent-gate-germany` passes.
- Sample ratio is information only on stock Flagsmith 2.295.2 (`srm_p_value` is null). It is a check only with `flagsmith-patches: srm` or a Flagsmith release that returns the value.
- Causes that only appear under production load (real clock skew on devices, ad blockers, buffer overflow at high volume) are out of reach of a CI run.
- Your tests must cooperate a little: sign in as the test user and append one journal line per journey.
- Tested against Flagsmith 2.295.2 only, with the Flagsmith-database warehouse.
- Linux runners only: the throwaway Flagsmith needs Docker with Linux containers.
- The GitLab template has not yet run on hosted GitLab.

## What's in this repository

| Folder | What it is |
|---|---|
| [`action/`](action/) | The GitHub Action (`action.yml`), the zero-dependency CLI (`bin/headcount.mjs`), the compose files, the GitLab template, the agent skill and the tests (`cd action && npm test`) |
| [`sample-app/`](sample-app/) | The storefront Headcount checks, with its Playwright journeys, the checkout API and the planted-fault benchmark (`faults/`) |
| [`site/`](site/) | The landing page, built from recorded runs (`node site/data.mjs && node site/build.mjs`) |
| [`upstream/`](upstream/) | The sample-ratio fix for Flagsmith and the patch Headcount mounts with `flagsmith-patches: srm` |
| [`docs/`](docs/) | The details behind each section of this page |

## License

MIT.
