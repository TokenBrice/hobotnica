# Releasing Hobotnica

1. Run `vp run release:bump X.Y.Z --dry-run` to preview the bump, then run `vp run release:bump X.Y.Z`. Add `## [X.Y.Z] - YYYY-MM-DD` below **Unreleased** in `CHANGELOG.md` and write the release notes.
2. Run the verification gate on the release commit:

   ```sh
   vp run check:versions
   vp run check:changed
   vp run build && TMPDIR=/tmp vp run smoke:artifact
   vp run desktop:test && vp run desktop:clippy && vp run desktop:fmt:check
   vp run desktop:build
   vp test run apps/server/integration/transferBudgetV2.integration.test.ts
   ```

   The artifact smoke test uses a local Chromium when available. Set `HOBOTNICA_BROWSER_EXECUTABLE` to select a browser explicitly.

3. After the release commit lands and CI passes, tag that commit with `git tag -a vX.Y.Z -m "Hobotnica vX.Y.Z"` and push the tag with `git push origin vX.Y.Z`.
4. The **Release** workflow checks the tag against all version manifests and publishes the corresponding changelog section to GitHub Releases. Verify that the release points to the tag and includes the expected notes.
