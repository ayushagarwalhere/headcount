# Drift alerts from Flagsmith's webhook

[Back to the README](../README.md)

`headcount export --check` only finds drift when someone runs it. `headcount watch` listens for Flagsmith's organisation webhook instead, so a rollout change made in the dashboard shows up as a pull request that updates `.headcount/experiment.json`:

```sh
export HEADCOUNT_WEBHOOK_SECRET=...   # the secret you give the webhook in Flagsmith
export FLAGSMITH_ADMIN_API_KEY=...    # organisation API key, for the re-export; env only
node bin/headcount.mjs watch --api https://api.flagsmith.com --environment <env key>
```

Then register the webhook under Organisation settings > Webhooks, or with `POST /api/v1/organisations/<id>/webhooks/ {"url": ..., "secret": ..., "enabled": true}`.

## What the receiver does

For each delivery the receiver ([`action/src/webhook.mjs`](../action/src/webhook.mjs), `node:http` and `node:crypto`, nothing else):

1. checks `X-Flagsmith-Signature`, the hex HMAC-SHA256 of the raw body, with a constant-time compare. Unsigned and badly signed deliveries get 401, and `watch` will not start without a secret.
2. keeps `AUDIT_LOG_CREATED` entries about the experiment in the committed file: the experiment and its rollout, its metrics, its audience segments, its flag and variations. Entries for other environments, projects, experiments, metrics or segments get 200 and are dropped. A redelivered audit entry is handled once.
3. waits for a burst to settle (3 s quiet by default, `--debounce`; at most 30 s, `--max-wait`), then runs the same export code as `headcount export` for that experiment.
4. when the file would change, writes a pull request into `.headcount-watch/<branch>/` (keep it out of git): the new `.headcount/experiment.json`, `change.diff`, `pr-title.txt`, `pr-body.md` and `proposal.json`. Only the changed values are rewritten, so a hand-formatted file gets a one-line diff. The folder is named after a hash of the new file, so the same live state is prepared once.

The title reads like `Flagsmith: rollout_percentage 10 -> 25 on PayPal button at checkout`, and the body lists each changed field and the audit entries behind it. That pull request then runs through Headcount itself like any other change to the experiment file: the check boots a throwaway Flagsmith from the new file and tells you whether every arm is still counted before anyone merges it.

`--open-pr` also pushes the branch from a separate git worktree and runs `gh pr create`, skipping it when an open pull request for the same branch exists. That path is in the code and unit-tested with a fake command runner, but it has not been run against a real repository yet.

## Private addresses

Flagsmith refuses webhook URLs on private network addresses ("URLs must not target internal or private network addresses."), so a real deployment needs a public URL or a tunnel to the receiver's port. A self-hosted instance can allow a host with `SSRF_ALLOWED_HOSTS`. A normal Headcount run leaves it unset, so Flagsmith keeps its default. The local demo sets `HEADCOUNT_SSRF_ALLOWED_HOSTS=host.docker.internal`, which loads [`action/compose/flagsmith.webhook-demo.yml`](../action/compose/flagsmith.webhook-demo.yml) on top of the throwaway stack.

## Measured

Live against a throwaway Flagsmith 2.295.2 (`cd sample-app && node faults/webhook-demo.mjs`): the private-address registration was refused, the webhook to `host.docker.internal` was accepted, the unsigned and badly signed probes got 401, and a rollout PATCH from 10% to 25% (424 ms) produced one signed `AUDIT_LOG_CREATED` entry that verified, and a prepared pull request 2.1 s after the PATCH. Three PATCHes back to back (30%, 35%, 40%, 1,346 ms in all) produced three entries, one export and one pull request (`10 -> 40`). A PATCH that set the same 40% again produced no audit entry, so nothing was delivered. Those deliveries, with timestamps and the environment key replaced and re-signed with a fake secret, are the fixture `test/webhook.test.mjs` replays.
