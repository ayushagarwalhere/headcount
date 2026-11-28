# Headcount check: findings, causes and fixes in detail

Load this when a finding or cause in SKILL.md needs more than its one-line fix. The code samples
are the planted faults of Headcount's sample storefront (a PayPal-button experiment on flag
`paypal_button`, metric event `checkout_completed`), each with the fix that makes lint and the full
check pass again.

Every lint finding carries `cause`: the item on Flagsmith's experiment troubleshooting list it
points at. The same ids come back from `headcount run` in `causes[].id`, so a lint finding and a
run cause with the same id take the same fix.

| Lint `rule` | `cause` | Level |
|---|---|---|
| `metric-event-not-sent`, `event-near-miss` | `event-name` | error (`metric-event-not-sent` is a warning when names are computed) |
| `identify-after-read` | `identified-late` | error |
| `never-identified`, `reset-before-event` | `unidentified` | error |
| `conditional-identify` | `unidentified` | warning |
| `no-flush` | `not-flushed` | error when nothing flushes anywhere, warning when a flush exists elsewhere |
| `timestamp-seconds` | `timestamp` | error |
| `large-payload` | `batch-size` | error above 2 MiB estimated, warning when the size depends on data |
| `unkeyed-variation`, `split-unknown-key` | `unkeyed-variation` | error |
| `trait-not-set` | `outside-rollout` | error |
| `flag-never-read` | none | warning |

Run-only cause: `warehouse` (Flagsmith answered 404 to event batches).

## Event names

Flagsmith matches metric events by exact name, case included.

```js
// fault: one branch sends a different name, so only the PayPal arm stops converting
flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : CONVERSION_EVENT);
// fix
flagsmith.trackEvent(CONVERSION_EVENT);
```

```js
// fault (event-name-case): the shared constant renamed
export const CONVERSION_EVENT = 'checkoutCompleted';
// fix
export const CONVERSION_EVENT = 'checkout_completed';
```

Lint reports `metric-event-not-sent` when the metric's own name is sent nowhere (and names the
near miss if there is one), `event-near-miss` when the exact name is still sent somewhere but a
near miss is sent too. An event that no metric counts and that is not close to one is listed in
`unmatchedEvents`, never flagged. If another tool needs its own event name, send that event in
addition to the metric event.

## Identity

The exposure is recorded for whoever is identified when the flag is read, and every event must
carry the same identity to join it.

```js
// fault (identify-at-checkout): identify moved after the read
const methods = paymentMethods(flag);
await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));
// fix: identify at sign-in, before any experiment flag is read
await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));
render();
```

```js
// fault (logout-before-conversion)
await flagsmith.logout();
flagsmith.trackEvent(CONVERSION_EVENT);
// fix
flagsmith.trackEvent(CONVERSION_EVENT);
await flagsmith.flushEvents();
await flagsmith.logout();
```

Server SDK: read the flag for an identity, e.g. `getExperimentFlag(flag, identifier, traits)` (the
sample's checkout service does this), or `getIdentityFlags(identifier, traits)`. A server-side post
to `/api/v1/events` needs `identifier` on each event.

`conditional-identify` is a warning because the full run only sees it if the tests take the other
path. The sample's consent fault, `if (country !== 'DE') await flagsmith.identify(...)`, is exactly
this: lint warns, the full run passes (its tests ship to GB). A consent condition may be required by
law, so do not remove it; ask the person how anonymous shoppers should be treated.

## Flushing

The browser SDK batches events on a timer. A shopper who closes the tab first loses them.

```js
// fault (drop-explicit-flush): both flushes removed
flagsmith.trackEvent(CONVERSION_EVENT);
// fix
flagsmith.trackEvent(CONVERSION_EVENT);
// Send the conversion before the shopper can close the tab.
await flagsmith.flushEvents();
```

The same applies to the exposure after the experiment flag is read. A `pagehide` /
`visibilitychange` listener that calls `flushEvents()` (or `sendBeacon`) also satisfies lint. Server
SDK: call `await flagsmith.close()` (or `flushEvents()`) before the process exits.

## Timestamps

Flagsmith expects milliseconds and rejects each event whose timestamp is in seconds.

```js
// fault (server-side-conversion-seconds)
events: [{ event: 'checkout_completed', identifier, timestamp: Math.floor(Date.now() / 1000) }],
// fix
events: [{ event: 'checkout_completed', identifier, timestamp: Date.now() }],
```

## Payload size

A batch over 2 MiB is rejected whole with 413, losing every event in it.

```js
// fault (receipt-image-on-event): a 900 x 900 canvas as a data URL
flagsmith.trackEvent(CONVERSION_EVENT, { value: receiptImage(order) });
// fix: the event carries no image; send an id if analytics needs one
flagsmith.trackEvent(CONVERSION_EVENT);
```

## Variations, split and audience (the experiment file)

`.headcount/experiment.json` is written by `headcount export` from the live experiment. If it has
`"key": null` on a variation, or a split share such as `"value:show-paypal"` that names no key, the
live variation has no key: Flagsmith attributes exposures by key, so that arm is never counted. The
fix is in Flagsmith (recreate the variation with a key, through the dashboard or the `mv-options`
endpoint), then a fresh `headcount export` by someone with the admin credential. Do not type the key
into the file: the check would then test an experiment that is not the live one.

`trait-not-set`: the audience segment reads a trait the identify path does not set.

```js
// fault (rename-country-trait)
return { shipping_country: shopper.country };
// fix: the trait key the segment "PayPal markets" reads
return { country: shopper.country };
```

If the rename is wanted, the segment in Flagsmith has to read the new trait first, then the file is
re-exported. Ask.

## Failing run rows with no cause

| Row `id` | Meaning | What to do |
|---|---|---|
| `coverage` | No journey journaled an event any metric counts, so no conversion could be checked | Add the event to the test's `journal({ tracer, arm, events: { checkout_completed: 1 } })` where the journey fires it |
| `quarantine` | Flagsmith quarantined identities: one identity was served more than one variation | Each tracer must be a fresh user: one test per `tracers()` entry, sign in as `tracer(t).id` |
| `exposures` | An arm's tracer exposures were not counted (or no tracer was served that arm) | Read the causes; none named: show `summary.md` and ask |
| `results` | An arm is missing from Flagsmith's results table | Same |
| `conversions` | Conversions the tests fired were not counted, or were counted twice (`the app sent N ... where the tests fired M`) | Same; a double count means an event fired twice per journey |

## Exit 2 messages you may see

| Message (after `headcount:`) | Meaning |
|---|---|
| `No experiment file at ...` | The repository has no `.headcount/experiment.json`; it needs a first `headcount export` (the person's job) or `--experiment <file>` |
| `... is not a valid Headcount experiment file` | The file was edited by hand or is from another tool; re-export |
| `docker compose could not start Flagsmith ...` | Docker problem or a busy port; the `next:` line says which. Try `--port <free port>` once |
| `Flagsmith did not become healthy ...` | Slow first boot; `headcount prepare` once, or raise `HEADCOUNT_BOOT_TIMEOUT` (seconds) |
| `No test command.` | Pass `--test-command` |
| `The tests ran but recorded no tracer journeys ...` | The tests do not use the tracer protocol (`HEADCOUNT_RUN`, `HEADCOUNT_JOURNAL`); setup for the person |
| `export needs an admin credential.` | Only the person can supply it; never ask for its value |
