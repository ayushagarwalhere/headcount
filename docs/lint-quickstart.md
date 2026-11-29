# Lint quickstart: one command, no setup

[Back to the README](../README.md) · [All lint rules and the benchmark](lint.md)

Headcount has two tiers. Most teams start with the first and add the second when an experiment matters enough to gate merges on it.

| Tier | Who | What runs | Needs | Planted faults caught |
|---|---|---|---|--:|
| 1. `headcount lint` | every Flagsmith user | reads your JS/TS source, runs nothing | Node 20+. Nothing else: no tests, no Docker, no Flagsmith | 9 of 13 with the experiment file, 5 of 13 without |
| 2. `headcount run` | teams with end-to-end tests | boots real Flagsmith in CI, replays your tests, asks Flagsmith what it counted | Docker, your Playwright tests, the experiment file | 13 of 13 |

Lint is a first opinion. The full run is the verdict.

## The one command

In your app's folder:

```sh
npx -y github:ayushagarwalhere/headcount#main lint
```

Use `#main`. The `v1` tag is older: installed through npm it stops before lint starts (its package left out a file the CLI reads at start-up), and it has no source-only mode, SARIF output or `lint-sarif` input. Inside the GitHub Action (`ayushagarwalhere/headcount/action@v1`) lint runs from the checkout, so `lint: only` works on `v1` too, as long as the experiment file is committed.

Exit codes: 0 no errors, 1 errors found, 2 could not run. `--help` lists every option.

### How long it takes

On the sample app (17 source files), lint itself reports 160 to 300 ms. A whole lint process measured 250 to 370 ms on an idle machine (the table in [lint.md](lint.md)); on a heavily loaded one it took 1 to 3 seconds, as much as starting Node did there.

The first `npx` call also has to fetch the repository from GitHub. That took 18 seconds to 2 minutes here, depending on the network, and `npx` fetches it again for each `github:` call. To pay that once, install it as a dev dependency:

```sh
npm install --save-dev github:ayushagarwalhere/headcount#main
npx headcount lint
```

## What lint needs, and what it reads

- **Node 20 or newer.** No packages beyond Node's own; Headcount has no dependencies.
- **Your JavaScript or TypeScript source.** It reads every `.js .mjs .cjs .jsx .ts .tsx` file and skips `node_modules`, tests, build output and minified bundles (`--src` and `--exclude` change that).
- **`.headcount/experiment.json`, optional.** `headcount export` writes it once from your Flagsmith project (an Admin API key, used on your machine only). Commit it; it holds no keys. Without it, lint runs in **source-only mode** and says so in its first line of output.

Lint never calls Flagsmith, never runs your code or tests, and sends nothing over the network.

### Which rules need the experiment file

| Rule | Runs without the export | Why |
|---|:-:|---|
| `identify-after-read` identify() after the experiment flag is read | yes | flags read with `getExperimentFlag()` count as experiment reads; with the export, any read of the exported flag does |
| `never-identified` the app never identifies | yes | same |
| `conditional-identify` identify() only on some paths (warning) | yes | code only |
| `reset-before-event` logout()/reset() before trackEvent | yes | code only |
| `no-flush` events not flushed | yes | code only |
| `timestamp-seconds` server-side timestamps in seconds | yes | code only |
| `large-payload` event metadata over the 2 MiB batch limit | yes | code only |
| `metric-event-not-sent` a metric's event is never sent | no | needs the metric event names |
| `event-near-miss` an event name close to a metric event | no | same |
| `unkeyed-variation` a variation with no key | no | reads the export itself |
| `split-unknown-key` the split names an unknown key | no | same |
| `trait-not-set` the audience reads a trait the app never sets | no | needs the segment rules |
| `flag-never-read` the experiment flag is never read | no | needs the flag name |

On the 13 planted faults in the sample app ([lint.md](lint.md) lists them):

| | Errors (lint step fails) | False positives on the unchanged app |
|---|--:|--:|
| With `.headcount/experiment.json` | 9 of 13 | 0 |
| Source-only (file deleted) | 5 of 13 (unidentified, identified-late, not-flushed, timestamp, batch-size) | 0 |

The four source-only misses that the export catches are the two event-name faults, the unkeyed variation and the renamed audience trait. `--source-only` forces this mode even when the file exists. A missing file at a path you passed with `--experiment` is still an error (exit 2), so a typo is never silently ignored.

## Sample output

With the experiment file, on the `event-name-case` fault:

```text
headcount lint  1 error, 0 warnings  17 files, 217 ms

  ERROR   A metric event is never sent  public/lib/store.mjs:5
          Metric "Checkout Completion" counts the event checkout_completed; no code sends it, and public/app.mjs:67 sends checkoutCompleted instead (the value set at public/lib/store.mjs:5), which differs in case or separators. Flagsmith matches names exactly, so every conversion is lost.
          Likely cause (Flagsmith troubleshooting list): The event name does not match the metric exactly.

  Events sent: checkoutCompleted.
  Lint reads the source only; it cannot see what Flagsmith counts. The full check (headcount run) is the verdict.
```

Without it, on the `logout-before-conversion` fault:

```text
headcount lint  1 error, 0 warnings  17 files, 192 ms

  Source-only: no experiment file read (.headcount/experiment.json), so the rules that compare the code with the experiment (metric event names, variation keys, the split, audience traits) are off. Run `headcount export` once and commit the file to turn them on.

  ERROR   The identity is dropped before an event is tracked  public/app.mjs:68
          flagsmith.logout() on line 68 runs before trackEvent(CONVERSION_EVENT) on line 69 in pay(); the event is sent with no identity and cannot join an exposure.
          Likely cause (Flagsmith troubleshooting list): The user is not identified.
```

`--format json` gives the same result as JSON (`"sourceOnly": true` in source-only mode).

## Lint only in GitHub Actions

`lint: only` runs lint alone: no Docker, no Flagsmith, any runner. The job fails on lint errors and findings are annotated on the pull request.

```yaml
name: headcount-lint
on: pull_request
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ayushagarwalhere/headcount/action@main
        with:
          lint: only
```

## Findings in GitHub code scanning (SARIF)

`--format sarif` prints SARIF 2.1.0; `--sarif <file>` writes it next to whatever `--format` prints. In the Action, set `lint-sarif` and upload the file:

```yaml
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v4
      - uses: ayushagarwalhere/headcount/action@main
        with:
          lint: only
          lint-sarif: headcount-lint.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: headcount-lint.sarif
          category: headcount-lint
```

`if: always()` uploads the findings even when lint fails the job. The path is relative to the Action's `working-directory`; if you set one, prefix it in `sarif_file`. Paths inside the SARIF are relative to the repository root. Without the Action:

```sh
npx -y github:ayushagarwalhere/headcount#main lint --format sarif > headcount-lint.sarif
```

Code scanning needs GitHub Advanced Security on private repositories; public repositories have it.

## Before each commit

A git hook that lints with the staged change as the diff, so findings on staged lines name them. Save as `.git/hooks/pre-commit` and make it executable:

```sh
#!/bin/sh
git diff --cached --no-color > .git/headcount-staged.patch
npx headcount lint --diff-file .git/headcount-staged.patch
```

This uses the dev-dependency install above, so a commit does not wait for a fetch from GitHub. Lint reads the working tree, not only the staged files, because its rules follow constants and helpers across files. `git commit --no-verify` skips it.

## GitLab

Extend `.headcount-lint` from the template in [gitlab.md](gitlab.md).
