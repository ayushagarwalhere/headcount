# Kiln & Co.

A small storefront that re-creates Flagsmith's [PayPal button example](https://docs.flagsmith.com/experimentation/example-paypal-button), checked on every pull request by [Headcount](https://github.com/ayushagarwalhere/headcount).

The experiment: flag `paypal_button` with variation `show-paypal`, metric Checkout Completion (Occurrence of `checkout_completed`), audience segment "PayPal markets" (trait `country` in GB, US, DE). The browser app uses `@flagsmith/flagsmith`: it identifies the shopper at sign-in, reads the flag with `getExperimentFlag('paypal_button')` when checkout opens, tracks `checkout_completed` when the order is placed, and flushes events at both points so a closed tab loses nothing.

The 3D shelf on the shop page is presentational; it never loads under test automation and never touches the experiment path.

## Run it

```sh
npm install
FLAGSMITH_URL=http://localhost:8000 FLAGSMITH_ENVIRONMENT_KEY=<client key> npm start   # http://127.0.0.1:8310
npm test          # unit tests
npx playwright test   # one shopper journey
```

## The Headcount check

`.github/workflows/headcount.yml` runs it on pull requests that touch app or test code. Locally, with Docker running and the Headcount repo next to this one:

```sh
node ../action/bin/headcount.mjs run --test-command "npx playwright test"
```

`tests/e2e/headcount.mjs` is the whole tracer protocol: the journey spec declares one test per tracer with `tracers()`, each test signs in as `hc-<run>-<n>` in its own browser context and appends what it did to a journal.

## Planted faults

`faults/` holds one patch per cause in Flagsmith's troubleshooting list, each written as the pull request someone might plausibly open, plus one that Headcount cannot catch. `node faults/bench.mjs` applies each patch to a temporary copy, runs the unit tests and Headcount, and writes the comparison to `.run/bench/results.md`. `node faults/make-patches.mjs` regenerates the patches from `faults/faults.mjs` if the app changes.

`service/checkout-api.mjs` is the same experiment decided on the server with `@flagsmith/nodejs` 9.5.0, for Headcount's HTTP driver (`.headcount/journey.json`). Given `FLAGSMITH_SERVER_KEY` (a `ser.` key; Headcount creates one on its throwaway instance and passes it in), it evaluates locally: the SDK downloads the environment document once, refreshes it every 60 s, and `getExperimentFlag()` answers without an HTTP call while still buffering the `$flag_exposure` event. The order endpoint tracks `checkout_completed` server-side, and SIGTERM/SIGINT call `close()`, which sends whatever is still buffered. Without a server key it falls back to remote evaluation with `FLAGSMITH_ENVIRONMENT_KEY`. Run it with `npm run start:api`.

Four of the planted faults leave nothing a static reader can see (`headcount lint` is clean on all four) and only a live run catches them: `server-event-names-from-config` (the server's event name comes from a JSON tracking plan), `server-close-in-exit-hook` (`close()` moved into `process.on('exit')`, which never runs it to completion), `server-country-lowercase` (the `country` trait is still set, as `gb`), and `identify-on-first-order` (`identify()` moved into `lib/session.mjs` and called after the flag is read). The three `server-` ones run through the HTTP driver: `node faults/bench.mjs --only unchanged-http,server-event-names-from-config`.
