# Agent skill

[Back to the README](../README.md)

[`action/skills/headcount-check/`](../action/skills/headcount-check/SKILL.md) is an [Agent Skill](https://agentskills.io/specification) (a `SKILL.md` with `name` and `description` frontmatter, plus `scripts/` and `references/`) for coding agents. It applies when the agent has edited code that reads an experiment flag, tracks events or identifies users, or has changed `.headcount/experiment.json`, and has the agent check the branch before pushing:

1. `headcount lint --json`, then fix each finding by its rule id (the skill gives each id's meaning and fix pattern), then lint again.
2. `headcount run` when Docker is available, then read `result.json` and `summary.md`.
3. On red, apply the fix for each cause id. The agent stops and asks the person when the fix lives in Flagsmith itself (an unkeyed variation, drift between `experiment.json` and the live experiment), when `export` needs the admin credential (it never asks for the credential or stores it), when it cannot fix a cause, or when Docker is missing. It never reports green without a passing run.

`scripts/check.mjs` (no dependencies) wraps the CLI and prints a few lines per finding, each with its fix. It will not start a run when Docker is down or when a stack under Headcount's compose project is already up.

`references/EXAMPLES.md` has real lint output on the sample app (the baseline, a planted fault, and the same file after the fix) and a recorded run.

To install, copy the folder to your agent's skills folder (for example `.agents/skills/`). `npm test` (`test/skill.test.mjs`) checks the frontmatter against the specification and checks that every command, flag and environment variable the skill names exists in this CLI.
