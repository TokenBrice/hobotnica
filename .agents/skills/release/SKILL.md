---
name: release
description: Cut a Hobotnica release by bumping every version manifest and the changelog, verifying locally, pushing to main, and watching the automatic tag and GitHub release. Use only when the developer explicitly asks to release a version.
disable-model-invocation: true
---

# Release

[05_release.md](../../../docs/operations/05_release.md) is the runbook and owns the full verification gate. Never push unless the developer asked for this release.

1. **Bump.** Keep minor and patch versions to a single digit (`0`-`9`) and roll over instead of using `.10` (`0.4.9` -> `0.5.0`, `0.9.9` -> `1.0.0`). Preview, then apply:

   ```sh
   vp run release:bump <X.Y.Z> --dry-run
   vp run release:bump <X.Y.Z>
   ```

   [release-bump.mjs](../../../scripts/release-bump.mjs) updates every version manifest, inserts the `## [X.Y.Z] - <date>` heading under **Unreleased** in [CHANGELOG.md](../../../CHANGELOG.md), and rewrites the compare links. Write the release notes under that heading if it warns they are missing.

2. **Verify locally.** Run `vp run check:versions` and `vp run check:changed --server-suite` (plain `check:changed` skips CI's server shards), then the rest of the gate in [05_release.md](../../../docs/operations/05_release.md). Do not push while either fails.
3. **Push.** Commit the bump and push it to `main`. When CI succeeds on that commit, [auto-release.yml](../../../.github/workflows/auto-release.yml) tags `vX.Y.Z` through `workflow_run` and dispatches [release.yml](../../../.github/workflows/release.yml), which publishes the changelog section to GitHub Releases.
4. **Watch.** Follow CI, Auto Release and Release with `gh run list --branch main` and `gh run watch <run-id>`, then confirm the GitHub release points at the tag with the expected notes.

## Recovery

- Flaky CI on the release commit: `gh run rerun <run-id> --failed`. A green rerun triggers Auto Release again.
- CI passed but Auto Release failed or did not run: `gh workflow run auto-release.yml -f sha=<release-commit-sha>`.
- Tag exists but no release was published, and `main` is still at that version: `gh workflow run auto-release.yml -f sha=<tagged-commit-sha>`. It re-checks Desktop CI coverage before dispatching [release.yml](../../../.github/workflows/release.yml).
- Tag exists but no release was published, and `main` has moved to another version: Auto Release skips the commit and publishes nothing. Stop and refer the stranded release to a maintainer, who can dispatch the publisher as the runbook describes. Pushing or re-pushing a tag never publishes: `release.yml` runs only on `workflow_dispatch`.
- Auto Release computes whether the version gets GitHub's "latest" badge, so a backport needs no extra input.
- For anything else, follow [Recovery](../../../docs/operations/05_release.md#recovery).
