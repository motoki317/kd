---
name: release
description: >-
  Use to release kd: "release X.Y.Z", "tag a release", "ship a new version", or "publish the chart",
  and before you push any version tag. Covers the app (tag vX.Y.Z) and the Helm chart (tag
  chart-vX.Y.Z), their order, and the mistakes that leave a release half published.
---

# Release kd

Each pushed tag publishes immediately. Push a tag only when the user asks for the release. The app and the chart have separate versions.

| | App | Chart |
| --- | --- | --- |
| Tag | `vX.Y.Z` | `chart-vA.B.C` |
| Version comes from | The tag. No file to change | `version` in `charts/kd/Chart.yaml`. CI rejects a different tag |
| Workflow | `release.yaml` | `release-chart.yaml` |
| Publishes | GitHub Release, `ghcr.io/motoki317/kd:X.Y.Z`, and `latest` (no `v`) | `oci://ghcr.io/motoki317/charts/kd` |

## Release both

1. Find the current versions with `git tag --sort=-v:refname` and `charts/kd/Chart.yaml`.
2. Read the commits since the last app tag. Their subjects become the release notes. GoReleaser excludes `docs`, `test`, `chore`, `style`, and `ci` commits.
3. In `charts/kd/Chart.yaml`, set `version: A.B.C` and `appVersion: "X.Y.Z"`, without a `v`. Commit the change as `chore(chart): bump kd chart to A.B.C, pin appVersion X.Y.Z`.
4. Run the checks:
   ```bash
   go test ./internal/leakcheck/ && helm lint charts/kd && just check && just test && just build
   ```
5. Put the commit on `main` on GitHub. Confirm that CI passes.
6. Tag that commit for the app. Wait until `release.yaml` succeeds. The chart needs the image.
   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z
   gh run list --workflow release.yaml --limit 1   # then: gh run watch <id> --exit-status
   ```
7. Tag the same commit for the chart.
   ```bash
   git tag chart-vA.B.C && git push origin chart-vA.B.C
   gh run list --workflow release-chart.yaml --limit 1
   ```
8. Confirm the result:
   ```bash
   gh release view vX.Y.Z
   helm show chart oci://ghcr.io/motoki317/charts/kd --version A.B.C
   ```

For the app alone, skip steps 3 and 7. For the chart alone, change only `version` in step 3 and skip step 6.

## If something goes wrong

Do not move or delete a published tag without explicit instruction from the user. The image and `latest` are already public. Release the next patch version instead.

Update this file if you change the pipeline. The [release ADR](../../../docs/ADR/20260612-release-pipeline.md) explains the reasons.
