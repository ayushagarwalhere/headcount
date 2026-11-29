[![Watch the Headcount demo](https://img.youtube.com/vi/MTzPsB921ow/0.jpg)](https://youtu.be/MTzPsB921ow)

# Headcount

**A unit test for your Flagsmith experiment.** Headcount runs your app's end-to-end journeys against a throwaway Flagsmith instance and fails the pull request if an experiment stops counting users.

![Flagsmith says the experiment is Running while Headcount's check is red and names the broken line.](docs/hero.png)

A code change can silently stop an experiment from recording conversions. The app's tests still pass, and Flagsmith still says "Running." On [pull request #2](https://github.com/ayushagarwalhere/headcount/pull/2), Headcount found that the PayPal variant fired 19 conversions but Flagsmith counted **0**.

## Try it

Install the setup helper with `npx headcount-ci init`. It creates the workflow, copies a tracer helper beside your Playwright spec, and guides you through exporting the experiment. The Flagsmith admin key stays on your machine; CI uses only its own throwaway instance. See the [setup guide](docs/setup.md).

Choose a tier:

- **Lint:** `npx headcount-ci lint` checks source code in seconds, without tests, Docker, or Flagsmith. It caught 9 of 13 planted faults.
- **Full check:** a GitHub Action runs your Playwright or HTTP journeys against real Flagsmith, checks its exposure and results counts, and reports the cause with a file and line. It caught 13 of 13 planted faults.

The sample app's stock pipeline caught 0 of 13. One additional planted fault passes intentionally because the tests never exercise the affected path. See the [benchmark and method](docs/benchmark.md).

## How it works

1. Boot a pinned, open-source Flagsmith instance in CI.
2. Recreate your committed experiment export in that instance.
3. Run your end-to-end journeys as fresh test identities.
4. Compare what the journeys did with what Flagsmith counted.
5. Fail the check and identify the likely cause when counts do not match.

Flagsmith is the oracle: every verdict comes from its own exposures and results endpoints. Headcount does not calculate experiment statistics. Read [the full flow](docs/how-it-works.md).

## Add it to your workflow

If your repository already runs Playwright in CI, add this step:

```yaml
- uses: ayushagarwalhere/headcount/action@v1
  with:
    test-command: npx playwright test tests/e2e/checkout.spec.mjs
```

Commit `.headcount/experiment.json` and add a small amount of journey-test code so each run signs in as a tracer and journals its outcome. Full setup details and options are in [docs/setup.md](docs/setup.md).

## What makes it useful

- **Actionable failures:** names the broken line and can post a one-click fix and PR summary.
- **Production impact:** optionally translates lost conversions into affected users per week.
- **Static and runtime checks:** lint is fast; the full check catches faults that are invisible in source.
- **More integrations:** supports server-side HTTP journeys, GitHub code scanning (SARIF), drift alerts, an MCP server, and local runs. See the [documentation](docs/).

The sample includes [live fault pull requests](https://github.com/ayushagarwalhere/headcount/pulls), a [red-to-green fix](docs/suggestions.md), and a [Flagsmith dashboard screenshot](docs/dashboard-screenshot.md).

## Limitations

- Headcount only sees paths your tests run; untested paths can still break.
- Sample-ratio checks need `flagsmith-patches: srm` or a Flagsmith release that returns `srm_p_value`.
- Production-only conditions such as real device clock skew, ad blockers, or high-volume buffer overflow are outside a CI run.
- Linux runners only: the throwaway Flagsmith needs Docker with Linux containers.
- The GitLab template has not yet run on hosted GitLab.

## Project

MIT licensed. The [GitHub Action](action/), [sample app and benchmark](sample-app/), [docs](docs/), and [live results page](https://ayushagarwalhere.github.io/headcount/) are in this repository.
