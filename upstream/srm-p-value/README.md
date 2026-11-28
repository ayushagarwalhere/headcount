# srm_p_value is null for experiments created through the API (draft fix, not posted)

Files here:

- `0001-fix-experimentation-Test-SRM-against-the-rollout-spl.patch`: `git format-patch` output
  against Flagsmith `v2.295.2` (5369ece), 3 files, +196/-58. Also applies to a copy of upstream
  main at 98fa536 (`git apply --check`, offsets only). The `Date:` header was removed (no
  timestamps in these files); `git am` still applies it and gives a tree identical to the
  commit. The `From:` line is the local git identity; `git am` then `git commit --amend
  --reset-author` changes it.
- `PR.md`: title and body for the pull request, ready to paste.
- `verify/`: the end-to-end script, its independent chi-square code, and the recorded results.
- `evidence/`: pytest output (patched and stock) and the stock image's own copy of the file.

Nothing has been posted. Upstream context, read before posting:

- Issue #9128 (open) reports this bug, with two cases: null while running, and null on every final
  result after completion.
- Draft PR #8798 (open, "Parked", by a maintainer) fixes the running case the same way this patch
  does: read the split from the rollout override. Its automated review left two points open. This
  patch takes the same approach and also answers the second point (exposures to a variant the
  split gives no traffic were dropped from the test). It does not fix the completion case.

Given #8798, the better first move is probably a comment on #9128 or #8798 offering this patch
(or its extra test and the zero-share rule) rather than a competing PR. `PR.md` is written so it
works either way.

## Root cause

`compute_results_summary` passes `_expected_variant_shares(experiment)` to `build_results_summary`,
which runs the chi-square test only when that dict is non-empty and every share is positive
(`srm_p_value` in `stats.py` returns `None` for any share `<= 0`).

In 2.295.2, `_expected_variant_shares` (`api/experimentation/services.py:421-471`, the TODO at
line 425) reads the multivariate allocations from the feature's environment-default feature state
(`feature_segment__isnull=True, identity__isnull=True`). But the experiment's split does not live
there:

1. `apply_experiment_rollout` (line 1115) writes the split onto a segment override for the
   experiment's rollout segment (`_write_rollout_override`), and on the first rollout it calls
   `_reset_default_allocations_to_control` (line 1087), which sets every option's environment-default
   weight to 0 ("identities outside the rollout cohort should all receive control").
2. Creating an experiment through the experiments API always applies the rollout, so every such
   experiment has all-zero defaults.
3. `_expected_variant_shares` therefore returns `{variant: 0.0, ..., control: 1.0}`, `srm_p_value`
   sees a zero share and returns `None`, and the payload stores `srm_p_value: null`.

The dashboard's "Sample ratio mismatch detected" caption (`ExperimentMetricScorecard.tsx`, shown
when `srm_p_value < 0.001`) can never appear for these experiments, and a null reads as "no
mismatch".

There is a second, smaller gap once the split is read from the right place: a variant with weight
0 in the split has to be left out of the test (it has no expected traffic, and a zero share makes
the whole test return `None`). If it is simply left out, exposures that land in it are ignored, and
those are exactly the mismatch SRM exists to catch. The SDKs only send exposures for identities in
the rollout cohort (`flagsmith-core.ts:1057`, `if (!flag.experiment?.inExperiment)`), so an
exposure in a zero-share variant cannot come from correct assignment.

## Fix

Two small changes in `api/experimentation/services.py`, no migration, no API change:

- `_expected_variant_shares` reads the live feature state of the experiment's rollout override
  (`feature_segment__segment_id=experiment.rollout_segment_id`) instead of the environment default.
  No rollout segment, or no live override, means no split to test (`{}`), as before for "no live
  state". Options with weight 0 are left out, and control is included only when the options leave
  a remainder. The unkeyed-option and over-allocation guards are unchanged.
- `build_results_summary` returns `srm_p_value = 0.0` when any non-quarantined identity was exposed
  to a variant that is not in the split. Otherwise it runs the existing chi-square test unchanged.

Not covered, same as #8798:

- After completion (`#9128` case 2): `_apply_rollout_decision` deletes the rollout override, so the
  split is gone and final results return `null`. Fixing that needs the split to be kept somewhere
  (for example on the experiment when it completes), which is a model change; left out of this
  minimal fix.
- A split changed while the experiment runs is compared, whole window, against the current split
  (the automated review's first point on #8798). Same as before the patch.

## Tests

In `api/tests/unit/experimentation/test_services.py`, in the file's existing Given/When/Then style:

- `test_expected_variant_shares__rollout_applied__returns_rollout_split`, parametrised over
  control remainder, partial rollout (10%), fully allocated (no control share) and a zero-weight
  variant. Each case goes through the real `apply_experiment_rollout` and first asserts that the
  environment default's allocations really are all 0, which is the bug's precondition.
- `..._all_variants_zero_weight__returns_empty`, `..._no_rollout__returns_empty`,
  `..._no_live_rollout_override__returns_empty` (the override deleted, as on completion).
- The unkeyed, mixed and over-allocated tests now build their split through the rollout (the
  over-allocated one edits the override's values past 100%).
- `test_build_results_summary__exposures_outside_split__srm_zero` and
  `..._unexposed_split_variant__srm_flags_it`.
- `test_compute_results_summary__experiment__queries_warehouse_and_builds` now applies a rollout
  first; on 2.295.2 it only passed because it created no rollout, so the defaults were never zeroed.

## Verification

All runs used the pinned image `docker.flagsmith.com/flagsmith/flagsmith:2.295.2@sha256:48905c66...`
with the patched file mounted over `/app/experimentation/services.py`. No image was built.

The image's file is the checkout's file. `docker run --rm --entrypoint cat <image>
/app/experimentation/services.py` is saved as `evidence/stock-2.295.2-services.py`; its sha256
(`7e44093a...e589b`) equals `git show v2.295.2:api/experimentation/services.py`, and the TODO is at
line 425 in both.

### Flagsmith's own tests, in the image

`verify/run-pytest.sh` starts Postgres 15.5 and the pinned image (as root, test packages installed
with pip into the throwaway container), mounts the checkout's `api/tests`, the patched
`test_services.py`, the patched `services.py` and the repo-root `experimentation/` folder (some
warehouse tests read `experimentation/postgres/events.sql`, which the image does not ship), and runs
pytest with Flagsmith's `pyproject.toml` settings.

| Run | Result | Log |
|---|---|---|
| Patched, `test_services.py` + `test_stats.py` | 188 passed | `evidence/pytest-patched-test_services.log` |
| Patched, all of `tests/unit/experimentation` | 911 passed | `evidence/pytest-patched-experimentation-suite.log` |
| Stock `services.py`, new `test_services.py` | 10 failed, 158 passed | `evidence/pytest-stock-with-new-tests.log` |

The 10 failures on the stock file are the four parametrised rollout-split cases,
`all_variants_zero_weight`, `no_rollout`, `overallocated_options`, `no_live_rollout_override`,
`compute_results_summary__experiment__queries_warehouse_and_builds` and
`exposures_outside_split__srm_zero`: each one is the bug or the zero-share rule. (A first full-suite
run without the `experimentation/` mount had 21 setup errors, all `FileNotFoundError` for
`/experimentation/postgres/events.sql`; with the mount, 911 passed.)

`flagsmith docgen events`, run in the image with the patched file, gives the same
`experimentation/services.py:<line>` references as the edited `_events-catalogue.md`.

### End to end, through the API

`verify/verify-srm.mjs` boots the stack with Headcount's compose file (plus
`flagsmith.srm-patch.yml` when `--patched`), creates everything through the REST API, creates three
experiments through `POST /api/v1/environments/{env}/experiments/` with `rollout_percentage` 100,
evaluates 300 identities each through `POST /api/v1/identities/`, sends one `$flag_exposure` per
identity that Flagsmith put in the experiment, with the variant Flagsmith served, then runs both
refreshes once. `verify/chi2.mjs` computes the Pearson chi-square p-value from the exposure counts
Flagsmith returned and the configured split, with its own incomplete-gamma code (no Flagsmith code).

Patched image (`evidence/e2e-patched.json`):

| Case | Split (variant/control) | Exposures counted | `srm_p_value` | Independent p |
|---|---|---|---|---|
| A, every exposure sent | 30/70 | treatment 94, control 206 | 0.6142946646634824 | 0.6142946646634991 |
| B, 60% of treatment exposures dropped | 50/50 | treatment 63, control 146 | 9.399129949084157e-9 | 9.399129949083738e-9 |
| C, 3 exposures claim variant b (weight 0) | a 50 / b 0 / control 50 | a 136, b 3, control 164 | 0 | 0 (exposures in a zero-share variant) |

Agreement is within 2e-14 for A and B. In C, Flagsmith served variant b to none of the 300
identities, as configured; the 3 b exposures were injected by the script.

Stock image, same script (`evidence/e2e-stock.json`): `srm_p_value` is `null` in all three cases,
including B, where the independent p-value is 2.4e-9 (treatment 59, control 144 against 50/50).
That is the bug as a user meets it: a broken split, and nothing on the results page says so.
