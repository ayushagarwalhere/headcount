# The verdict in the pull request conversation

[Back to the README](../README.md)

The full report goes to the job summary. Few reviewers open it, and GitHub does not show job summaries to visitors who are not signed in. So on `pull_request` events Headcount also keeps one short comment in the pull request conversation with the verdict.

The comment is sticky: each run edits it in place instead of adding a new one. When a fix lands and the check goes green, the same comment turns into the pass version. It is never deleted.

## What it says

For the `paypal-only-event-name` pull request in the sample app (browser job, `weekly-traffic: 4000`):

```md
### Headcount (browser): this pull request breaks the experiment

**Variation show-paypal is not counted: 0 of 18 Checkout Completion conversions counted.**
The event name does not match the metric exactly. Metric expects checkout_completed, app sends checkoutCompleted in variation show-paypal. [sample-app/public/app.mjs line 68](https://github.com/<owner>/<repo>/blob/<head sha>/sample-app/public/app.mjs#L68)

At 4,000 users a week who reach the paypal_button flag and match the PayPal markets audience, this PR would leave about 200 show-paypal users a week (about 29 a day) whose Checkout Completion conversions Flagsmith would not count (10% rollout x 50% split x 0 of 18 Checkout Completion counted in the tracer run).

One-click fix suggested on line 68 of `sample-app/public/app.mjs`.

| Variant | Test users sent | Exposures counted | Checkout Completion fired | Checkout Completion counted |
|---|--:|--:|--:|--:|
| `control` | 26 | 26 | 21 | 21 |
| `show-paypal` | 26 | 26 | 18 | **0** |

Full report: [the Actions run](https://github.com/<owner>/<repo>/actions/runs/<run id>) (job summary and the report artifact).

<details><summary>All checks, causes and notes</summary> ... </details>
```

The same pull request with the fault removed:

```md
### Headcount (browser): pass

**Every variant still counted: 23 of 23 test users in control, 29 of 29 in show-paypal.**

| Variant | Test users sent | Exposures counted | Checkout Completion fired | Checkout Completion counted |
|---|--:|--:|--:|--:|
| `control` | 23 | 23 | 15 | 15 |
| `show-paypal` | 29 | 29 | 24 | 24 |

Full report: [the Actions run](...) (job summary and the report artifact).
```

When every variant got the same number of test users, the headline reads "Every variant still counted: 15 of 15 test users in each."

In order:

- **Headline.** On a red check, the variant that is not counted and what it lost. Then the cause from Flagsmith's troubleshooting list, with a link to the exact file and line on the pull request's head commit. A cause on a removed line is named without a link, since that line is not in the head commit.
- **Impact**, when `weekly-traffic` is set. See [impact.md](impact.md).
- **One-click fix**, when a suggestion is on the pull request from this run or an earlier one. See [suggestions.md](suggestions.md).
- **Per-variant table.** Test users sent and exposures counted, then for each metric the conversions the tests fired and the ones Flagsmith counted. Numbers that fell short are bold.
- **Link to the Actions run**, built from `GITHUB_SERVER_URL`, `GITHUB_REPOSITORY` and `GITHUB_RUN_ID`.
- **The rest, collapsed**: every check row, every cause, the impact footnote, the run's notes, and any note about posting suggestions.

When the check cannot run at all (Docker missing, Flagsmith did not boot), the comment changes to "could not run" with the first line of the error, so an old pass or fail does not stay up. The job summary says the same.

## One comment per job leg

Each leg of a matrix keeps its own comment, titled with the leg: "Headcount (browser)" and "Headcount (checkout-api)" in this repository. A hidden marker finds it again on the next run:

```html
<!-- headcount-comment:headcount-browser -->
```

The key is the `artifact-name` input, so set it per matrix leg, as this repository's workflow does (`artifact-name: headcount-${{ matrix.path }}`). Without it the key is the job id and the driver (`<job>-tests`), which is the same on every rerun but does not tell two legs with the same driver apart. The title drops a leading `headcount-`.

The legs do not share one comment. They finish at about the same time, and GitHub has no way to edit part of a comment: each leg would read the old body and the later write would drop the other leg's section.

## Posting

With the `pr-comment` input on (the default), on `pull_request` events, after the run:

1. list the pull request's conversation comments (`GET /repos/{owner}/{repo}/issues/{number}/comments`, every page) and look for this leg's marker, preferring a comment a bot wrote;
2. if there is one and its text differs, edit it (`PATCH /repos/{owner}/{repo}/issues/comments/{id}`); if the text is the same, do nothing;
3. otherwise create it (`POST /repos/{owner}/{repo}/issues/{number}/comments`).

A 403, 404 or 422 (a fork pull request, a read-only token) or a network error is a note in the job summary. It never fails the job and never changes the verdict. The summary also says whether the comment was created or updated, with its link.

## Setup

The `pull-requests: write` permission covers all three endpoints. GitHub lists the issue comment endpoints under both the Issues and the Pull requests permissions, and either one is enough for a comment on a pull request. `issues: write` is not needed. It is the same permission the one-click fixes use:

```yaml
jobs:
  headcount:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      # ...
      - uses: ayushagarwalhere/headcount/action@v1
        with:
          test-command: npx playwright test tests/e2e/checkout.spec.mjs
          # pr-comment: 'false'   to turn it off
```

| Input | Default | Meaning |
|---|---|---|
| `pr-comment` | `true` | Keep the verdict comment on `pull_request` events. `false` turns it off. |
| `github-token` | `${{ github.token }}` | The token used to list, create and edit the comment (shared with suggestions). |
| `artifact-name` | empty | Also the key of the leg's comment. Set it per matrix leg. |

On pull requests from forks, the default token is read-only, so the comment is skipped with a note and the verdict stays in the check and the job summary.

## Local mode

`headcount run --pr-comment --pr <number> --repo <owner/repo> --commit <head sha>` with `HEADCOUNT_GITHUB_TOKEN` set posts the same comment from a laptop. `HEADCOUNT_COMMENT_LEG` sets the leg key, and `--working-directory` the prefix for file links.
