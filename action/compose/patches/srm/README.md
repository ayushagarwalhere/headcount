# srm patch

`services.py` is `api/experimentation/services.py` from Flagsmith 2.295.2 with one change
applied: the sample-ratio check reads the experiment's split from its rollout override instead
of the environment default, and identities exposed to a variant the split gives no traffic count
as a mismatch. The change, its tests and how it was verified are in
`upstream/srm-p-value/` in the Headcount repository (a patch drafted for Flagsmith; not merged
upstream).

`compose/flagsmith.srm-patch.yml` mounts this file read-only over `/app/experimentation/services.py`
in the pinned image. Nothing else in the image changes. Headcount refuses the patch with any image
other than the pinned 2.295.2 digest, because the file replaces that release's copy whole.

Flagsmith is BSD-3-Clause licensed; its licence is in `LICENSE-flagsmith.md` next to this file.

Check the file against the release it was made from:

```
docker run --rm --entrypoint cat docker.flagsmith.com/flagsmith/flagsmith:2.295.2 /app/experimentation/services.py > original.py
diff original.py services.py
```
