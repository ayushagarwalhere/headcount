# Real outputs

Recorded on Headcount's sample storefront (`sample-app/`, experiment "PayPal button at checkout" on
flag `paypal_button`, metric event `checkout_completed`). Only local paths are replaced by
placeholders; millisecond figures vary from run to run.

## Lint on the unchanged app (exit 0)

`headcount lint --json`:

```json
{
 "version": 1,
 "ok": true,
 "errors": 0,
 "warnings": 0,
 "ms": 88.9,
 "files": 15,
 "experiment": ".headcount/experiment.json",
 "findings": [],
 "sent": {
  "checkout_completed": [
   "public/app.mjs:67",
   "service/checkout-api.mjs:43"
  ]
 },
 "unmatchedEvents": [],
 "dynamicEvents": []
}
```

The same through the helper (`node scripts/check.mjs lint`):

```text
lint: 0 errors, 0 warnings (15 files, 80.7 ms), exit 0.
Lint is a first opinion. Only `run` (exit 0) is a green check.
```

## Lint with a fault applied (exit 1)

A scratch copy of the app with the planted fault `paypal-only-event-name`: PayPal orders send their
own completion event.

```js
flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : CONVERSION_EVENT);
```

`headcount lint --json`, the finding:

```json
{
 "rule": "event-near-miss",
 "cause": "event-name",
 "level": "error",
 "title": "An event name is a near miss of a metric event",
 "causeTitle": "The event name does not match the metric exactly",
 "message": "public/app.mjs:68 sends checkoutCompleted, a near miss of the metric event checkout_completed that differs in case or separators. Flagsmith counts exact names only, so these conversions never reach the metric. It is sent on one branch only (when method === 'paypal'), so one arm can stop converting while the others look healthy.",
 "location": {
  "file": "public/app.mjs",
  "line": 68,
  "text": "flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : CONVERSION_EVENT);"
 },
 "change": null
}
```

The helper with the change as a patch (`node scripts/check.mjs lint --diff-file paypal-only-event-name.patch`):

```text
ERROR event-near-miss [cause event-name] public/app.mjs:68
  public/app.mjs:68 sends checkoutCompleted, a near miss of the metric event checkout_completed that differs in case or separators. Flagsmith counts exact names only, so these conversions never reach the metric. It is sent on one branch only (when method === 'paypal'), so one arm can stop converting while the others look healthy.
  in this change: public/app.mjs:68 (added) flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : CONVERSION_EVENT);
  fix: Replace the near-miss string with the exact metric event (same case and separators). On a branch, every branch must send the metric event; a second event for another dashboard goes in addition, never instead.
lint: 1 error, 0 warnings (15 files, 83 ms), exit 1.
Lint is a first opinion. Only `run` (exit 0) is a green check.
```

After the fix the skill prescribes (`flagsmith.trackEvent(CONVERSION_EVENT);`), lint again:

```text
lint: 0 errors, 0 warnings (15 files, 102.2 ms), exit 0.
Lint is a first opinion. Only `run` (exit 0) is a green check.
```

## A finding the agent must not fix alone

Planted fault `variation-without-key`, where the re-exported file has a variation with no key:

```text
ERROR unkeyed-variation [cause unkeyed-variation] .headcount/experiment.json:8
  Variation with value "show-paypal" of paypal_button has no key. Flagsmith attributes exposures by key, so that arm is never counted. Recreate the variation with a key (mv-options) and export again.
  fix: .headcount/experiment.json is an export of the live experiment: a variation with no key there means the live variation has none either. The fix is in Flagsmith (recreate the variation with a key), then `headcount export`. Never hand-edit the key in.
  ask the person: always (needs a change in Flagsmith and an admin credential)
ERROR split-unknown-key [cause unkeyed-variation] .headcount/experiment.json:18
  The split gives a share to value:show-paypal, which is not the key of any variation (none have keys).
  fix: The split names a key no variation has. The export and the live flag disagree, or the file was edited by hand. Do not edit the split to make lint pass.
  ask the person: always (experiment.json must come from `headcount export`)
lint: 2 errors, 0 warnings (15 files, 107 ms), exit 1.
Lint is a first opinion. Only `run` (exit 0) is a green check.
```

## The full check on the same fault (recorded, exit 1)

A recorded `headcount run` of the `paypal-only-event-name` case from Headcount's planted-fault
benchmark (15 tracers per arm, 2 workers), read with `node scripts/check.mjs result <run dir>`:

```text
FAIL (exit 1)  run bpaypal157, 52 tracers, boot to verdict 49.5 s
failing: conversions show-paypal Checkout Completion: 0 of 18 conversions counted for checkout_completed
cause event-name: Metric expects checkout_completed, app sends checkoutCompleted in variation show-paypal. at public/app.mjs:68 (added line) flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : CONVERSION_EVENT);
  fix: Same fix as lint `event-near-miss`: send the exact metric event name; the cause names the arm when only one arm is wrong.
note: Rollout raised from 10% to 100% on the throwaway instance so every tracer is enrolled; the split and the audience are unchanged.
files: <run dir>/summary.md (the PR comment), <run dir>/result.json, <run dir>/report.html
```

The failing row in `result.json`:

```json
{
 "id": "conversions",
 "arm": "show-paypal",
 "metric": "Checkout Completion",
 "event": "checkout_completed",
 "status": "fail",
 "expected": 18,
 "counted": 0,
 "text": "0 of 18 conversions counted for checkout_completed"
}
```

and Flagsmith's results table from `summary.md`:

| Arm | Tracers sent | Exposures counted | Metric | Identities in results | Metric value | Tests fired | Rate |
|---|--:|--:|---|--:|--:|--:|--:|
| `control` | 26 | 26 | Checkout Completion | 26 | 21 | 21 | 80.8% |
| `show-paypal` | 26 | 26 | Checkout Completion | 26 | **0** | 18 | 0.0% |

The unchanged app, recorded the same way:

```text
PASS (exit 0)  run bunchanc81, 52 tracers, boot to verdict 47.7 s
note: Rollout raised from 10% to 100% on the throwaway instance so every tracer is enrolled; the split and the audience are unchanged.
files: <run dir>/summary.md (the PR comment), <run dir>/result.json, <run dir>/report.html
```
