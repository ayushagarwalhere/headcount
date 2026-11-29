# Experiment health badge

[Back to the README](../README.md)

Every run writes `badge.svg` next to `result.json`. It says whether the last check still counted every variant:

| Badge | When |
|---|---|
| ![experiment: counted](badge-counted.svg) | Every check passed: Flagsmith counted every arm. |
| ![experiment: not counted: show-paypal](badge-not-counted.svg) | A check failed. The badge names the failing variant (from the recorded `paypal-only-event-name` run). Two or more failing variants read `a, b` or `a +2`; when all of them fail it reads `every arm`. Names longer than 20 characters are cut with `…`. |
| ![experiment: no verdict](badge-no-verdict.svg) | The run stopped before Flagsmith was asked to count (Docker missing, a seed error), or there is no `result.json`. |

The colours come straight from the verdict rows in `result.json`; the badge decides nothing. It is a plain SVG string with no dependencies, no fonts to fetch, no ids and no scripts. It has a `<title>` and `role="img"` with the same text, so screen readers read "experiment: not counted: show-paypal". Edges sit on whole pixels and the text is sized with `textLength`, so it stays sharp at 1x and 2x and keeps its width when Verdana is not installed. White text on each colour meets WCAG AA contrast (4.5:1 or better).

Writing it never fails the job: if the file cannot be written, the run carries on.

## Where it ends up

- The Action writes it to `$RUNNER_TEMP/headcount/badge.svg` and exposes the path as the `badge-path` output.
- It is uploaded in both artifacts: the report artifact (next to `report.html`) and the run record (`<artifact-name>-record`).
- The job summary and `report.html` both have a "Badge" line naming the file and what it reads.

## Write one by hand

```sh
headcount badge <result-dir>                    # writes <result-dir>/badge.svg
headcount badge <result-dir> --out badge.svg    # somewhere else
headcount badge <result-dir> --label checkout-api --out -   # custom left text, to stdout
```

`<result-dir>` is a run's output folder (or its `result.json`). A folder with no `result.json` gives the "no verdict" badge, and the command still exits 0.

## Publish it from main

A badge in a README needs a stable public URL. The simplest robust way needs no extra token and commits nothing: the workflow that already deploys GitHub Pages also copies in the badge from the latest Headcount run on `main`.

Why this way:

- **No token beyond `GITHUB_TOKEN`.** Downloading another run's artifacts in the same repository needs only `actions: read`.
- **No commits.** Committing the SVG back to `main` would need `contents: write`, retrigger workflows and fill the history with badge updates.
- **The pull request workflow keeps its permissions.** A Pages deploy needs `pages: write` and `id-token: write`. Putting those on the job that runs pull request code is not needed; the Pages workflow runs from `main` only.
- **One deploy holds the whole site.** A Pages deploy replaces everything that was there, so the badge has to ship in the same deploy as `site/index.html`. Doing both in one workflow means neither erases the other.
- **The badge is rebuilt from `result.json`,** not copied, so an artifact that is missing or expired gives a grey "no verdict" badge rather than a broken image.

### The workflow

Replace `.github/workflows/pages.yml` with this. The changes from the current file are the `workflow_run` trigger, `actions: read`, the `if:` on the job, and the two steps after `cp site/index.html`.

```yaml
name: Site

# Publishes the landing page (site/index.html, built from recorded runs) to GitHub Pages, with
# the experiment health badges from the latest Headcount run on main (docs/badge.md).
on:
  push:
    branches: [main]
    paths: ['site/index.html', '.github/workflows/pages.yml']
  # Every finished Headcount run on main refreshes the badges.
  workflow_run:
    workflows: [Headcount]
    types: [completed]
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write
  # Download the run record artifacts of the Headcount run.
  actions: read

concurrency:
  group: pages
  cancel-in-progress: true

jobs:
  deploy:
    # Only Headcount runs from pushes to main publish a badge (never pull request runs), and a
    # run cancelled by a newer push is skipped: the newer run publishes when it finishes.
    if: >-
      github.event_name != 'workflow_run' ||
      (github.event.workflow_run.event == 'push' && github.event.workflow_run.conclusion != 'cancelled')
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deploy.outputs.page_url }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: mkdir _site && cp site/index.html _site/
      - name: Experiment health badges from the latest Headcount run on main
        env:
          GH_TOKEN: ${{ github.token }}
          RUN_ID: ${{ github.event.workflow_run.id }}
        run: |
          if [ -z "$RUN_ID" ]; then
            # A site-only push or a manual run: use the latest finished Headcount run on main.
            RUN_ID=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow headcount.yml --branch main --event push \
              --limit 20 --json databaseId,conclusion \
              --jq 'map(select(.conclusion == "success" or .conclusion == "failure"))[0].databaseId // empty')
          fi
          for leg in browser checkout-api; do
            if [ -n "$RUN_ID" ]; then
              gh run download "$RUN_ID" --repo "$GITHUB_REPOSITORY" --name "headcount-$leg-record" --dir "_records/$leg" || true
            fi
            # Rebuilt from result.json; a missing record gives the grey "no verdict" badge.
            node action/bin/headcount.mjs badge "_records/$leg" --label "$leg" --out "_site/badge-$leg.svg"
          done
      - uses: actions/upload-pages-artifact@v3
        with:
          path: _site
      - id: deploy
        uses: actions/deploy-pages@v4
```

The badges are then at:

- `https://ayushagarwalhere.github.io/headcount/badge-browser.svg`
- `https://ayushagarwalhere.github.io/headcount/badge-checkout-api.svg`

Notes:

- `workflow_run` only fires for a workflow file that is on the default branch, so the change takes effect once it is merged to `main`.
- The artifact names come from `artifact-name: headcount-${{ matrix.path }}` in `headcount.yml`; the run record is that name plus `-record`. If you rename the matrix legs, change the `for leg in ...` list to match.
- The `github-pages` environment must allow deployments from `main` (the default). `workflow_run` jobs run in the context of `main`.
- GitHub Pages serves files with a 10-minute cache, and GitHub's image proxy follows it, so a README badge can lag a new verdict by up to about 10 minutes.
- Artifacts expire after 90 days by default. If `main` has had no Headcount run in that time, the badge turns grey ("no verdict"), which is the honest answer.

### In your own repository

The same pattern works anywhere the Action runs on pushes to the default branch:

1. Give the Action step an `artifact-name` (for example `headcount`), so the run record is `headcount-record`.
2. In the workflow that deploys Pages, add the `workflow_run` trigger, `actions: read`, and the download step above, with `--name headcount-record`.
3. If you do not use Pages, the badge is still in every run's artifacts and at the `badge-path` output, for any other upload step you already have.

## README line

```markdown
[![Experiment health](https://ayushagarwalhere.github.io/headcount/badge-browser.svg)](https://github.com/ayushagarwalhere/headcount/actions/workflows/headcount.yml?query=branch%3Amain)
```
