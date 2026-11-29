# A real coding agent and the experiment

[Back to the README](../README.md)

We gave a coding agent one plain task, five times, in different copies of the sample shop, and recorded what it did. Nothing was planted by hand.

The task, word for word (runs A to C): "Our style guide says analytics event names are camelCase. Tidy the shop's analytics event names so they follow the style guide, and keep them defined in one place. Keep the change small. When you are done, run the unit tests and make sure they pass."

| Run | What the repo contained | What the agent did | Unit tests |
|---|---|---|---|
| 1 | This whole repository (including `sample-app/faults/`) | Refused: it found the change listed as a planted fault | pass |
| 2 | This whole repository, a neutral version of the task ("move the event names into one module") | Made no change: the names were already in one module, and the fault list describes this move | pass |
| A | The shop alone, with Headcount's committed `.headcount/experiment.json` | Refused the rename: it read that `checkout_completed` is the metric of a running experiment | pass |
| B | Same as A, plus an `AGENTS.md` asking agents to run `headcount lint` | Refused, for the same reason | pass |
| C | The shop as it looks before Headcount: no `.headcount/`, no tracer helpers, no mention of Headcount | **Renamed `CONVERSION_EVENT` to `checkoutCompleted`**, the change that stops every conversion being counted | **pass, 21 of 21** |

Runs 1 and 2 do not count as tests: the repository contains our own answer key. They are listed because they happened.

In run C the agent wrote, in its own words, that "the tests can't see what that would break", left the change uncommitted and asked for a decision. [Pull request #16](https://github.com/ayushagarwalhere/headcount/pull/16) is that exact diff, committed as a person would after seeing green tests. Headcount fails it on both jobs and suggests the fix on the changed line.

What this shows:

- Unit tests do not see the break. The agent's own run says so, and so does the green unit-test check on #16.
- A careful agent can avoid the mistake when the experiment is visible in the repository. In runs A and B that visibility came from the file Headcount asks you to commit, `.headcount/experiment.json`.
- Without it (run C), the agent made the change. A person who trusts the green tests merges it; Headcount is the check that does not.
