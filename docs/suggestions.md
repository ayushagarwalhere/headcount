# One-click fix suggestions

[Back to the README](../README.md)

When the check fails and the cause sits on a line the pull request added, Headcount posts a review comment on that line with a GitHub suggestion block. The author clicks "Commit suggestion" and the fix is in.

For the `paypal-only-event-name` pull request in the sample app, the comment on `sample-app/public/app.mjs` line 68 reads:

````md
Headcount: The metric counts `checkout_completed`, but this line sends `checkoutCompleted`, so Flagsmith never counts these conversions.

```suggestion
  flagsmith.trackEvent(method === 'paypal' ? 'checkout_completed' : CONVERSION_EVENT);
```

<!-- headcount-suggestion:a9bef051480d2e2a -->
````

## Which causes get a suggestion

Only fixes that are an exact edit of the one line the cause points at. A wrong one-click fix is worse than none, so anything else gets the usual annotation and no suggestion.

| Cause | Fix | Example |
|---|---|---|
| Event name does not match the metric | The quoted event literal on the line becomes the metric's exact event name | `'checkoutCompleted'` to `'checkout_completed'`; `"checkout.completed"` in a JSON config |
| Trait key renamed | The object key becomes the trait the audience segment reads | `{ shipping_country: ... }` to `{ country: ... }` |
| Trait value in the wrong case | A literal value becomes the segment's value, when the segment lists it (EQUAL or IN) and they differ only in case | `{ country: 'gb' }` to `{ country: 'GB' }` |
| Timestamp in seconds | `Math.floor(Date.now() / 1000)` (also `round`, `trunc`, `new Date().getTime()`) becomes `Date.now()` | `timestamp: Math.floor(Date.now() / 1000)` to `timestamp: Date.now()` |

No suggestion is made when:

- the line was removed, not added (a dropped `flushEvents()`, a deleted `flushInterval`);
- the fix spans more than one line or needs a decision (identify earlier, stop logging out, shrink the event metadata, give a variation a key in Flagsmith);
- the line holds the wrong name more than once, or computes it (`code.toLowerCase()`);
- the file is a test, whose assertions follow whatever the code does.

Indentation is kept exactly; only the literal changes.

## Posting

On `pull_request` events, with the `suggestions` input on (the default), the Run Headcount step:

1. lists the pull request's review comments and skips any suggestion whose hidden marker `<!-- headcount-suggestion:<hash> -->` is already there, so reruns never post twice;
2. reads the file on the pull request head commit and checks the line still reads as the diff says (the job may have checked out a merge commit whose lines are shifted); if not, it skips that suggestion;
3. posts `POST /repos/{owner}/{repo}/pulls/{number}/comments` with `commit_id` (the head SHA), `path` (repo-relative, the `working-directory` prefixed), `line` (the line in the head file) and `side: RIGHT`.

A 403, 404 or 422 (a fork pull request, a read-only token, a line GitHub does not see in the diff) is a note in the job summary, never a job failure. Every suggestion is also printed in the job summary under "Suggested fix", with the old line and the new line, so it shows even when posting is not allowed.

## Setup

The job needs permission to write pull request review comments:

```yaml
jobs:
  headcount:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      # ... install the app and its browsers ...
      - uses: ayushagarwalhere/headcount/action@v1
        with:
          test-command: npx playwright test tests/e2e/checkout.spec.mjs
          # suggestions: 'false'   to turn it off
          # github-token: ...      a different token, if the default one cannot comment
```

Inputs:

| Input | Default | Meaning |
|---|---|---|
| `suggestions` | `true` | Post one-click fixes on `pull_request` events. `false` turns it off. |
| `github-token` | `${{ github.token }}` | The token used to list and post review comments. |

## Local mode

`headcount run --suggest` prints the suggestions after the report and appends them to `--summary`. With `--pr`, `--commit`, `--repo` and `HEADCOUNT_GITHUB_TOKEN` set it also posts them, which is what the Action does.

For a recorded run, without Docker:

```sh
node bin/headcount.mjs suggest --result .run/bench/event-name-case/result.json \
  --diff-file faults/event-name-case.patch
```

```text
Suggested fix:
  public/lib/store.mjs:5  The metric counts `checkout_completed`, but this line sends `checkoutCompleted`, so Flagsmith never counts these conversions.
    - export const CONVERSION_EVENT = 'checkoutCompleted';
    + export const CONVERSION_EVENT = 'checkout_completed';
```

`--experiment` gives the segment values for trait value fixes, `--working-directory` the prefix for paths, `--json` machine-readable output.
