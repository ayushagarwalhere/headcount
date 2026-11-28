# Sample-ratio check

[Back to the README](../README.md)

A sample-ratio check asks whether users split between the variants (arms) in the ratio the experiment set. Flagsmith reports it as `srm_p_value`: the chance of a split at least this uneven if bucketing is working. A tracer is a test user Headcount creates, one per run of the journey (`hc-<run>-<n>`).

## On stock Flagsmith

On the stock image the sample-ratio row is information only. In 2.295.2 `srm_p_value` is always null for experiments created through the experiments API: the first rollout zeroes the environment default's allocations, and Flagsmith reads the expected split from there (upstream issue Flagsmith/flagsmith#9128, draft PR #8798). Headcount prints the null and asserts nothing, exactly as before.

## With the patch

With `flagsmith-patches: srm` (CLI `--flagsmith-patches srm`) Headcount boots the same pinned image with one file mounted over it: [`action/compose/patches/srm/services.py`](../action/compose/patches/srm/services.py), which is 2.295.2's `services.py` plus the fix drafted in [`upstream/srm-p-value/`](../upstream/srm-p-value/README.md) (read the split from the rollout override; exposures in a variant the split gives no traffic count as a mismatch). Nothing is rebuilt, and the patch is refused with any other image. Flagsmith then returns a number, and the row becomes a fifth check: it fails when `srm_p_value < 0.001`.

A run with the patch sends at least 120 tracers, because Flagsmith only computes the value from 100 exposed identities; below that it is still null and the row stays informational, with a line saying why. The bind mount does not work under GitLab docker-in-docker.

## Why 0.001

It is the threshold of Flagsmith's own "Sample ratio mismatch detected" caption (`ExperimentMetricScorecard.tsx`) and its docs ("a one-in-a-thousand event or rarer"), so Headcount goes red exactly where Flagsmith's dashboard would warn.

Tracers are not hand-placed in arms: each is a fresh identity `hc-<run>-<n>` that Flagsmith buckets by hash, and the run id is new every run. So on a correct app the per-arm counts are a binomial draw (like counting heads in a run of coin flips) and the p-value is close to uniform. The exact binomial chance of a false red at a 50/50 split is 0.067% of runs at 120 exposed identities and 0.10% at 158. A rerun draws new identities, so a false red does not repeat (unless `--run-id` is pinned). The cost is power: at 120 identities and 50/50 an arm has to lose about a third of its exposures before the check fires.

## What it adds to the four checks

The four checks ([how-it-works.md](how-it-works.md#the-four-checks)) already compare every arm's exposures with the tracers the tests saw there, so any loss of exposures from finished journeys fails the exposures row first. The sample-ratio check covers the slack the other checks allow on purpose: journeys that died before their page showed an arm are accepted either way, so an arm whose journeys die more often than the other's can slip through them.

We looked for a planted fault that only this check catches and did not find a realistic one in the sample. Every tracer runs the same journey on the same browser, so a one-arm crash hits all of that arm's tracers, and then the exposures row already fails ("no tracer was served"). A partial one-arm loss needs something that differs between shoppers in the same arm, which the sample's tests do not have.

## Measured with the patch

On the same laptop as the benchmark. The sample's baseline passed: 120 tracers, control 68 and show-paypal 52 exposed, `srm_p_value = 0.144` (a chi-square on 68/52 against 50/50 gives the same), 1 min 20 s boot to verdict. The `variation-without-key` fault still failed on the exposures and results rows and named its cause; Flagsmith skips SRM for an unkeyed option, so that row stayed informational. Through the API ([`upstream/srm-p-value/verify/`](../upstream/srm-p-value/verify/)), a 30/70 split read 0.614, a 50/50 split with 60% of one arm's exposures dropped read 9.4e-9, and the stock image returned null for both.
