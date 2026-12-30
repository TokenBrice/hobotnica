# Releasing Hobotnica

Pushing a version bump to `main` is the whole release: once CI passes on that commit, automation tags it and publishes the GitHub release. The [release skill](../../.agents/skills/release/SKILL.md) is the agent-facing checklist.

## 1. Write the notes and bump

Write the release notes under `## [Unreleased]` in `CHANGELOG.md`, then preview and apply the bump. Keep minor and patch versions to a single digit (`0`-`9`) and roll over instead of using `.10` (for example `0.4.9` -> `0.5.0`, `0.9.9` -> `1.0.0`):

```sh
vp run release:bump X.Y.Z --dry-run
vp run release:bump X.Y.Z
```

[`release-bump.mjs`](../../scripts/release-bump.mjs) updates every version manifest (`apps/server`, `apps/cockpit`, and `packages/contracts` `package.json`, `apps/desktop/tauri.conf.json`, `Cargo.toml`, and `Cargo.lock`), moves the **Unreleased** notes under a new `## [X.Y.Z] - YYYY-MM-DD` heading, and points the `[Unreleased]` and `[X.Y.Z]` compare links at the new version. It refuses re-bumping a version already listed below a newer release. Rerunning it for the latest release keeps the existing heading and notes and rewrites only those two compare links.

## 2. Verify locally

Run the gate on the release commit:

```sh
vp run check:versions
vp run check:changed --server-suite
vp run build && TMPDIR=/tmp vp run smoke:artifact
vp run desktop:test && vp run desktop:clippy && vp run desktop:fmt:check
vp run desktop:build
```

Plain `check:changed` leaves the server shards to CI; `--server-suite` also runs CI's four server shards, the transfer budgets, and (with a local Chromium) the server browser tests, so a red shard never lands on `main` with the version bump.

[`check-versions.ts`](../../scripts/check-versions.ts) fails unless every manifest, the latest `CHANGELOG.md` heading, the `[X.Y.Z]` compare link, and the `[Unreleased]` compare base all name the same version, minor and patch are single digits (`0`-`9`), and the release section has notes. The artifact smoke test uses a local Chromium when available; set `HOBOTNICA_BROWSER_EXECUTABLE` to choose one.

## 3. Push and watch

Commit the bump and push it to `main`. Then follow CI, Auto Release, and Release with `gh run list --branch main` and `gh run watch <run-id>`.

- [`auto-release.yml`](../../.github/workflows/auto-release.yml) runs on `workflow_run` after **CI** completes on `main`. Its read-only check job runs [`auto-release.mjs`](../../.github/scripts/auto-release.mjs) from `main`: it releases only a green push to `main` whose version matches the tip of `main`, skips versions already published, refuses draft releases, and requires a green **Test Desktop** run covering the release commit (from this CI run, or the last run since desktop inputs changed). The tag job then creates `vX.Y.Z` and dispatches `release.yml`.
- [`release.yml`](../../.github/workflows/release.yml) runs only on `workflow_dispatch`; pushing a tag publishes nothing. It checks that CI passed on the tagged commit and that the same **Test Desktop** coverage rule holds ([`release-gate.mjs`](../../.github/scripts/release-gate.mjs)), reruns `check-versions.ts` against the tag, and publishes that version's `CHANGELOG.md` section as the GitHub release. Confirm the release points at the tag and has the expected notes.

Both workflows run without installing dependencies, so the scripts they call stay plain Node ([Scripts](../internals/17_scripts.md#zero-dependency-plain-node)).

## Recovery

- Flaky CI on the release commit: `gh run rerun <run-id> --failed`. A green rerun triggers Auto Release again.
- CI passed but Auto Release failed or did not run: `gh workflow run auto-release.yml -f sha=<release-commit-sha>`.
- Tag exists but no release was published, and `main` is still at that version: rerun Auto Release with the tagged commit, `gh workflow run auto-release.yml -f sha=<tagged-commit-sha>`. It publishes the existing tag after checking **Test Desktop**.
- Tag exists but no release was published, and `main` has moved to another version: Auto Release skips any commit whose version differs from the tip of `main`, so it cannot publish the older tag. A maintainer can dispatch the publisher: `gh workflow run release.yml --ref main -f tag=vX.Y.Z`. Its gate fails instead of waiting when CI has not finished, is red, or **Test Desktop** does not cover the tagged commit.
