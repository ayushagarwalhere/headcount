# Lint: a first opinion in under a second

[Back to the README](../README.md)

`headcount lint` is a static pre-flight. It reads the app's source and `.headcount/experiment.json`, runs nothing, and needs no Docker and no Flagsmith. In the Action it runs before Flagsmith boots (input `lint`, default `true`), so its findings are annotated on the pull request while the full check is still starting. It looks for the causes on Flagsmith's troubleshooting list that leave a mark in the code:

| Rule | Cause it points at |
|---|---|
| Every metric's event is sent somewhere (`trackEvent`, or an `event:` field posted to `/api/v1/events`) with exactly that name; a near miss (case, camel or snake, a small typo) is named, including one sent on one branch of a conditional only. Events no metric counts are listed, not flagged. | Event names match your metrics exactly |
| `identify()` runs after the experiment flag is read in the same function; the app never identifies; a server-SDK read with no identity; `logout()` or `reset()` before `trackEvent` in the same function; `identify()` behind a condition (warning) | The user is identified |
| A function that reads the flag or tracks an event with no `flushEvents()` after it and no pagehide flush; a server-SDK file with no `close()` | Buffered events were sent before the app exited |
| A `timestamp:` on a server-side event post that divides by 1000 (seconds, not milliseconds) | Event timestamps are within the accepted window |
| Event metadata built from `toDataURL`, base64 and the like, with a size estimate when the canvas size is in the code | A batch over 2 MiB is rejected whole |
| A variation in the export with no key; a split share naming no variation key | Every variation has a label |
| A trait the audience segment reads that the identify path never sets (per call site, following helper functions and spreads) | The identity is inside the rollout and audience |

```sh
node bin/headcount.mjs lint                       # in the app's folder; --base origin/main for diff lines
node bin/headcount.mjs lint --json                # machine-readable
node bin/headcount.mjs lint --annotate --summary "$GITHUB_STEP_SUMMARY"
```

Exit codes: 0 no errors, 1 errors found, 2 could not run. With `lint: true` its findings annotate the PR but do not decide the job; with `lint: only` the job is lint alone and fails on lint errors; `lint: false` turns it off. GitLab: extend `.headcount-lint` from the same template (see [gitlab.md](gitlab.md)).

## Measured on the planted faults

`node faults/lint-bench.mjs` in the sample app:

| Planted pull request | Planted cause | Lint result | Causes lint named | Named the planted cause | Same without the diff | Lint time (median) | Process time (median) |
|---|---|---|---|---|---|--:|--:|
| No change (baseline) | none | clean (exit 0) | none | n/a | yes | 93 ms | 256 ms |
| Use camelCase for analytics event names | event-name | error (exit 1) | event-name | yes | yes | 107 ms | 271 ms |
| Report PayPal orders with their own completion event | event-name | error (exit 1) | event-name | yes | yes | 105 ms | 272 ms |
| Forget the shopper as soon as the order is placed | unidentified | error (exit 1) | unidentified | yes | yes | 112 ms | 274 ms |
| Identify the shopper lazily, at checkout | identified-late | error (exit 1) | identified-late | yes | yes | 100 ms | 272 ms |
| Re-export the experiment after the variation was recreated through the API | unkeyed-variation | error (exit 1) | unkeyed-variation | yes | yes | 123 ms | 317 ms |
| Rename the country trait to shipping_country | outside-rollout | error (exit 1) | outside-rollout | yes | yes | 101 ms | 258 ms |
| Let the SDK batch events on its own timer | not-flushed | error (exit 1) | not-flushed | yes | yes | 117 ms | 279 ms |
| Record the conversion on the server, where ad blockers cannot drop it | timestamp | error (exit 1) | timestamp | yes | yes | 101 ms | 276 ms |
| Attach the receipt image to checkout_completed for the analytics team | batch-size | error (exit 1) | batch-size | yes | yes | 95 ms | 255 ms |
| Read server-side analytics event names from the tracking plan file | event-name | clean (exit 0) | none | no | yes | 107 ms | 277 ms |
| Batch server events every five minutes and flush them in one exit hook | not-flushed | clean (exit 0) | none | no | yes | 101 ms | 262 ms |
| Quote shipping on the checkout options, with country codes in lower case | outside-rollout | clean (exit 0) | none | no | yes | 96 ms | 250 ms |
| Create Flagsmith identities only for shoppers who place an order | identified-late | clean (exit 0) | none | no | yes | 98 ms | 250 ms |
| Wait for consent before identifying shoppers in Germany | none | warning only (exit 0) | unidentified | n/a | yes | 104 ms | 254 ms |

Planted faults with a cause from the list: 13.
Lint flagged 9 of 13 (at error level, failing the lint step: 9 of 13); named the planted cause: 9 of 13.
Findings on the unchanged baseline (false positives): 0.
Consent-gate case (the full run passes it, its tests never ship to DE): lint warns (conditional-identify).
Slowest single lint process: 374 ms (node start-up included), over 16 source files.

Produced by `node faults/lint-bench.mjs`: each patch applied to a scratch copy (verified), then `headcount lint --diff-file <patch>` 5 times (median shown) and once with no diff. No Docker, no Flagsmith. Machine: win32 10.0.26300, 12 logical CPUs, 16 GB RAM, shared with other workloads.

## What the table shows, and what it does not

The lint rules were written alongside the first ten patches, so 9 of 9 on those says the rules work on the faults they were written for. It does not say how lint does on code it has never seen. The four added afterwards, with the same causes in shapes that leave no mark in the source, show the other side: 0 of 4 (details in [server-side.md](server-side.md)).

Lint is a first opinion and the full run is the verdict, because lint cannot see what Flagsmith counts: whether the environment has a connected warehouse, whether an identity lands inside the rollout, event names computed at run time, call order across functions and files (an `identify()` in another module that runs too late), timestamps that come from a client clock, or batch sizes that depend on real data. It also only reads JavaScript and TypeScript.

The other way round, lint warns on the consent-gate case that the full run passes, because the code shows a path the tests never take.
