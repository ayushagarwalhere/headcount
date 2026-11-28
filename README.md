# Headcount

**Headcount fails a pull request when the change makes your Flagsmith experiment stop counting users.**

[![A red check on pull request #2: "Headcount: The event name does not match the metric exactly: sample-app/public/app.mjs#L68. Metric expects checkout_completed, app sends checkoutCompleted in variation show-paypal."](docs/red-check-pr2.png)](https://github.com/ayushagarwalhere/headcount/pull/2)

*A real check on [pull request #2](https://github.com/ayushagarwalhere/headcount/pull/2). The app's unit tests pass. Headcount fails it and names the line that broke the experiment.*

## Try it yourself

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

## Why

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

**Lint pre-check.** `headcount lint` reads your code and the experiment file in under a second, with no Docker and no Flagsmith. In the Action it runs first and annotates the pull request while Flagsmith boots. It is a first opinion: it missed 4 of the 13 faults because they leave no mark in the source. [docs/lint.md](docs/lint.md)

**Server-side SDK.** Some apps pick the variant on the server with "local evaluation": the SDK downloads the flag rules once and decides each user without calling Flagsmith. The sample's checkout API works this way, and Headcount drives it over HTTP (`driver: http`). [docs/server-side.md](docs/server-side.md)

**Flagsmith's results page.** After the verdict, Headcount logs in to the throwaway Flagsmith and saves a screenshot of the experiment page in the report, like the one above. It never changes the verdict. [docs/dashboard-screenshot.md](docs/dashboard-screenshot.md)

**Drift alerts.** When someone changes the live experiment in the dashboard, the committed copy goes stale. `headcount watch` listens to Flagsmith's webhook and prepares a pull request that updates `.headcount/experiment.json`. [docs/webhook.md](docs/webhook.md)

**Sample-ratio check.** This asks whether users split between variants as the experiment set. Stock Flagsmith 2.295.2 returns no value, so Headcount only prints it. With `flagsmith-patches: srm` it boots a patched build and fails below 0.001. The upstream fix is drafted in [upstream/srm-p-value/](upstream/srm-p-value/README.md). [docs/sample-ratio.md](docs/sample-ratio.md)

**Agent skill.** [action/skills/headcount-check/](action/skills/headcount-check/SKILL.md) has a coding agent run lint and then a full check before it pushes, and fix each cause. [docs/agent-skill.md](docs/agent-skill.md)

**GitLab.** A CI template you include and extend. It needs a runner that allows privileged containers. [docs/gitlab.md](docs/gitlab.md)

**Local mode.** The same check from a laptop before you push, with Docker and Node 20+. [docs/local-mode.md](docs/local-mode.md)

## For the judges

**Use of Flagsmith.** Flagsmith is the oracle. Headcount computes no statistics: every pass or fail is a number from Flagsmith's own exposures and results endpoints, on the open-source release, unmodified by default. Take Flagsmith out and there is nothing left to check against.

**Impact.** Any team that runs a Flagsmith experiment and has end-to-end tests can add the check with one step, one committed file and a dozen lines in a test. It never holds a production key: CI only talks to its own throwaway instance.

**Creativity.** Flagsmith's [sdk-spec](https://github.com/Flagsmith/sdk-spec) also boots Flagsmith in CI, to test that the SDKs behave. Headcount tests that your app, after this pull request, still produces events Flagsmith counts, and it reads the results endpoints, which sdk-spec does not. A note for the Flagsmith team: [action/docs/note-for-flagsmith.md](action/docs/note-for-flagsmith.md).

**Demo video.** Video: link coming. <!-- SLOT: link to the public video once recorded. -->

| Track 03 checklist item | How Headcount meets it |
|---|---|
| Self-hosted Flagsmith | Every run boots a fresh open-source Flagsmith 2.295.2 and tears it down. |
| Integrations and plugins | A GitHub Action (`action/action.yml`) that runs on hosted CI in this repo ([Actions](https://github.com/ayushagarwalhere/headcount/actions)). A GitLab CI template (`action/gitlab/headcount.gitlab-ci.yml`) that has not run on hosted GitLab yet. |
| Developer tools | A merge gate for experiment instrumentation, plus the same check from a laptop. |
| Easy for others to reuse | One step in an existing Playwright job, one committed file, a dozen lines in a test. |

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
