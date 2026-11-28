# Local mode

[Back to the README](../README.md)

The same check from a laptop, before pushing. It is the code path the Action runs:

```sh
node bin/headcount.mjs prepare      # once: pre-migrated database image
node bin/headcount.mjs run --test-command "npx playwright test"
```

It needs Docker and Node 20+, uses ports 8300 (Flagsmith), 8301 (proxy) and whatever your app uses, prints the report in the terminal, and removes the stack when it is done.

Exit codes: 0 every arm counted, 1 an arm is not counted, 2 the check could not run.

The benchmark in [benchmark.md](benchmark.md) and the laptop timings in [run-time.md](run-time.md) were all produced in local mode.

## Development

```sh
cd action
npm test    # verdict engine and cause finder, including replays of recorded Flagsmith runs
```
