# Flagsmith's own results page

[Back to the README](../README.md)

Every number in Headcount's summary comes from Flagsmith, but a job summary is still Headcount talking. So after the verdict, before teardown, Headcount opens the throwaway instance's own dashboard (the pinned image serves it on the same port as the API), logs in as the user the run signed up, opens the experiment's page and saves it as `flagsmith-results.png` (and the experiments list as `flagsmith-experiments.png`) next to `summary.md`. The Action uploads both in the report artifact, the job summary says "Flagsmith's own results page: see the `flagsmith-results` screenshot in the `headcount-report-…` artifact", and `report.html` shows it under Flagsmith's results (embedded when the PNG is under 450 KB, linked otherwise).

## Example

This is from a later run of the same `paypal-only-event-name` fault shown in [how-it-works.md](how-it-works.md#what-a-red-check-looks-like) (26 tracers, that is test users, per arm this time). Flagsmith's dashboard says Running, control converts at 80.8%, and the only hint is a "Collecting data" banner, while Headcount's check is red because the PayPal arm counted 0 of 18 conversions. Here the dashboard does show show-paypal at 0.0%, but nothing on it says the experiment is broken: a 0% arm reads as a losing variation, not a lost event.

![Flagsmith's dashboard for the PayPal experiment during the red run: status Running, 52 users enrolled, control 26 exposures at 80.8%, show-paypal 26 exposures at 0.0%](../action/docs/flagsmith-results-paypal-only-event-name.png)

It took 30.9 s on this laptop (login, the experiment page, the list page), after the verdict and outside "boot to verdict".

## Details

- Playwright comes from the app under test, the same install the tracer tests use; Headcount itself still has no dependencies. If the app has no Playwright, or Chromium will not start, or the page does not load within 90 s, the shot is skipped with a note in the summary. It never changes the verdict or the exit code.
- Dates the dashboard renders (the "started" fact, "As of" lines, chart axis labels) are covered with grey boxes in the shot.
- `dashboard-screenshot: false` (CLI `--no-dashboard-screenshot`) turns it off.
