# GitLab

[Back to the README](../README.md)

```yaml
include:
  - remote: https://raw.githubusercontent.com/ayushagarwalhere/headcount/v1/action/gitlab/headcount.gitlab-ci.yml

headcount:
  extends: .headcount
  variables:
    HEADCOUNT_TEST_COMMAND: npx playwright test tests/e2e/checkout.spec.mjs
```

The template is [`action/gitlab/headcount.gitlab-ci.yml`](../action/gitlab/headcount.gitlab-ci.yml). It needs a runner that allows privileged containers (for `docker:dind`). It caches the pre-migrated database image the same way the Action does. GitLab has no inline annotations, so the verdict is the job status and the summary is a job artifact.

For the static pre-flight alone, extend `.headcount-lint` from the same template (see [lint.md](lint.md)).

Two limits:

- It has not been run on hosted GitLab yet.
- The `flagsmith-patches: srm` bind mount does not work under GitLab docker-in-docker (see [sample-ratio.md](sample-ratio.md)).
