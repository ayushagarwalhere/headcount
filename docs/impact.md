# Impact in users

[Back to the README](../README.md)

A red check says a variant (arm) is not counted. With `weekly-traffic` set, the job summary, the pull request comment, the terminal report and `report.html` also say about how many real users a week that would affect.

## The input

```yaml
- uses: ayushagarwalhere/headcount/action@v1
  with:
    test-command: npx playwright test tests/e2e/checkout.spec.mjs
    weekly-traffic: 4000
```

From the command line: `headcount run --weekly-traffic 4000 ...`.

**Weekly traffic** is the number of users a week who reach the code that reads the experiment's flag in production and match the experiment's audience segment, if it has one. For the sample shop that means shoppers a week who open checkout (where `paypal_button` is read) and ship to GB, US or DE (the `PayPal markets` segment).

It is a number you supply, from your own analytics. Headcount has no production data and does not guess it. Leave the input empty and no line is printed.

Count users before the rollout, not after: Headcount applies the experiment's rollout percentage itself. Count only users who match the audience: Headcount cannot know what fraction of your real users match it.

## The arithmetic

For each failing arm:

| Step | From | Formula |
|---|---|---|
| Share of weekly traffic in the arm | The committed experiment file (`.headcount/experiment.json`) | rollout percentage x the arm's split |
| Share lost | The failing check in this run | (expected - counted) / expected |
| Users affected a week | | weekly traffic x share of traffic x share lost |
| Users affected a day | | users a week / 7 |

- The rollout is the committed one. The throwaway instance raises it to 100% so every tracer is enrolled (the run's notes say "Rollout raised from 10% to 100% on the throwaway instance"). That 100% is never used here.
- The control arm's split is 100% minus the variations' splits, as Flagsmith allocates it.
- When an arm has more than one failing check, the line uses the one that says most:
  - **exposures**: tracers sent against exposures counted. Users lost here are not counted in the arm at all.
  - **results**: the arm is missing from Flagsmith's results table. That check fails only when the arm has no identities there, so the share lost is all of it. Users lost here are missing from results.
  - **conversions**: conversions the tests fired against what Flagsmith counted, using the metric with the largest loss. Users lost here are users whose conversions are not counted.
- A failing check that counted more than expected (an app that fires twice per order) is not a loss and gets no line.
- An arm that no tracer reached, or that the committed split gives no traffic, gets a line saying the loss cannot be sized, and no number.
- Numbers are rounded only when printed: whole numbers below 1,000, three significant figures above, "less than 1" below one. Every one is shown as "about".

Each line ends with its inputs in brackets, so a reader can redo the sum.

## Example from a recorded run

The `paypal-only-event-name` fault sends `checkoutCompleted` from the PayPal button only. Its recorded run (`sample-app/.run/bench/paypal-only-event-name/result.json`) failed one check: `show-paypal` conversions, 0 of 18 counted. The committed experiment has a 10% rollout, a 50% split for `show-paypal` and the `PayPal markets` audience.

- Share of traffic: 10% x 50% = 0.05
- Share lost: (18 - 0) / 18 = 1
- Users a week: 4,000 x 0.05 x 1 = 200
- Users a day: 200 / 7 = 28.57, shown as about 29

The line Headcount prints for that record at `weekly-traffic: 4000`:

> At 4,000 users a week who reach the paypal_button flag and match the PayPal markets audience, this PR would leave about 200 show-paypal users a week (about 29 a day) whose Checkout Completion conversions Flagsmith would not count (10% rollout x 50% split x 0 of 18 Checkout Completion counted in the tracer run).

followed by this footnote:

> Weekly traffic is the number given to Headcount. Rollout and split are the committed experiment's, not the 100% the throwaway instance used. The share lost is the tracer run's, assumed to hold for real users in that arm. Headcount cannot know what fraction of real users match the audience, so the traffic number must count only users who do. Tracer conversion rates are synthetic and are not used.

The `event-name-case` record breaks both arms, so it prints two lines, one for `control` (0 of 23 counted) and one for `show-paypal` (0 of 16), each about 200 users a week.

The test `action/test/impact.test.mjs` computes both from the recorded runs when they are present.

## When there is no line

- The check passed.
- The check could not run (no verdict).
- `weekly-traffic` is empty.
- `weekly-traffic` is not a positive number (for example `lots`, `0` or `-5`). The run's notes then say `weekly-traffic "lots" is not a positive number of users a week, so the impact line is left out.` The job's result is unchanged: a bad value never fails it.

Commas and underscores in the number are accepted (`4,000`, `4_000`).

## Limits

- The share lost comes from a few dozen synthetic tracers. It is assumed to hold for real users in the arm. A fault that only hits paths your tests do not run is not in it.
- For conversions, the line counts users in the arm whose conversions would go uncounted when they convert. Headcount does not know how many real users convert, and it does not use the tracer conversion rate, which is synthetic.
- There is no money figure, no conversion rate and no time to detect. Headcount has no data for any of them.
- For `count` and `sum` metrics the share lost is a share of events or value, applied to users. That is an approximation and the bracket shows the numbers it came from.
- An audience fault (such as `rename-country-trait`) changes who is enrolled at all. The line reports the arm the tracers fell into, which is what the run measured, not what production enrolment would become.
