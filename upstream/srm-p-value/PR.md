# Pull request draft (not posted)

Branch: `fix/experiment-srm-rollout-split-zero-share` (any name; #8798 already uses `fix/experiment-srm-rollout-split`)

Commit: the patch in this folder, `fix(experimentation): Test SRM against the rollout split`.

If #8798 is still open when this is posted, consider posting the "Changes" part as a comment on
#8798 or #9128 instead, offering the extra rule and tests. As a PR it should say "Contributes to",
since the completion case in #9128 stays open.

Title:

    fix(experimentation): Test SRM against the rollout split

Body:

    Thanks for submitting a PR! Please check the boxes below:

    - [x] I have read the [Contributing Guide](/Flagsmith/flagsmith/blob/main/CONTRIBUTING.md).
    - [ ] I have added information to `docs/` if required so people know about the feature.
    - [x] I have filled in the "Changes" section below.
    - [x] I have filled in the "How did you test this code" section below.

    ## Changes

    Contributes to #9128 (the "while running" case). Related: #8798, which takes the same approach for the split.

    `srm_p_value` is null for every experiment created through the experiments API. `_expected_variant_shares` reads the multivariate allocations from the feature's environment default, but the first `apply_experiment_rollout` zeroes those (`_reset_default_allocations_to_control`) and keeps the experiment's split on the rollout segment's override. So the expected shares are always `{variant: 0.0, ..., control: 1.0}`, `srm_p_value` sees a zero share and returns `None`, and the "Sample ratio mismatch detected" caption can't appear.

    - `_expected_variant_shares` now reads the live feature state of the experiment's rollout override (`feature_segment__segment_id=experiment.rollout_segment_id`). No rollout segment or no live override gives `{}` (SRM skipped), as "no live state" did before. Options with weight 0 are left out of the split, and control is only included when the options leave a remainder. The unkeyed-option and over-allocation guards are unchanged.
    - `build_results_summary` returns `srm_p_value = 0.0` when non-quarantined identities were exposed to a variant that isn't in the split. Leaving zero-weight variants out of the chi-square would otherwise ignore exactly that traffic (the second point CodeRabbit raised on #8798). SDKs only send exposures for identities in the rollout cohort, so this can't come from correct assignment.
    - `_events-catalogue.md`: line numbers for the `services.py` events moved.

    Not in this PR: the completion case from #9128. `_apply_rollout_decision` deletes the rollout override, so after completion there's no split left to read and final results stay `null`. Keeping the split would need it stored somewhere (for example on the experiment at completion), which felt like a separate change. A split edited mid-run is still compared, across the whole window, with the current split, as before.

    ## How did you test this code?

    Unit tests in `tests/unit/experimentation/test_services.py`:

    - `test_expected_variant_shares__rollout_applied__returns_rollout_split`, parametrised (control remainder, 10% rollout, fully allocated, zero-weight variant). Each case goes through the real `apply_experiment_rollout` and first asserts that the environment default's allocations are all 0.
    - `..._all_variants_zero_weight__returns_empty`, `..._no_rollout__returns_empty`, `..._no_live_rollout_override__returns_empty`.
    - The unkeyed, mixed and over-allocated tests now build their split through the rollout.
    - `test_build_results_summary__exposures_outside_split__srm_zero` and `..._unexposed_split_variant__srm_flags_it`.
    - `test_compute_results_summary__experiment__queries_warehouse_and_builds` applies a rollout first. On the current code it only passed because it never created one, so the defaults were never zeroed.

    I ran them inside the `2.295.2` image with this `services.py` mounted, against Postgres 15.5: `test_services.py` and `test_stats.py` give 188 passed. With the unpatched `services.py` and the new tests, 10 fail, all on the bug (the rollout-split cases, no-rollout, over-allocated, no live override, the compute test, and the zero-share rule). The whole `tests/unit/experimentation` directory gives 911 passed with the patch.

    End to end on the `2.295.2` image with the patched file mounted: experiments created through `POST .../experiments/`, identities evaluated through `/api/v1/identities/`, one `$flag_exposure` per served identity through `/api/v1/events`, then both refreshes. A 30/70 split with every exposure sent gave `srm_p_value` 0.614 (an independent chi-square on the returned counts, 94/206, gives the same to 13 digits); a 50/50 split with 60% of the treatment exposures dropped (63/146) gave 9.4e-9; three exposures in a variant with weight 0 gave 0. On the unpatched image the same script returns `null` for all three.
