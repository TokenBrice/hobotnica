// @effect-diagnostics nodeBuiltinImport:off - Runs the release commands in an isolated fixture checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { cargoLock, cargoManifest, jsonManifests, readChangelogVersion } from "./check-versions.ts";

it("validates release tags and updates only the version manifests when bumping", () => {
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-release-test-"));
  try {
    const files = [...jsonManifests, cargoManifest, cargoLock, "CHANGELOG.md"];
    for (const file of [...files, "scripts/check-versions.ts", "scripts/release-bump.mjs"]) {
      const target = NodePath.join(temp, file);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.copyFileSync(new URL(`../${file}`, import.meta.url), target);
    }
    NodeFS.writeFileSync(NodePath.join(temp, "package.json"), '{"type":"module"}');
    const run = (...args: string[]) =>
      NodeChildProcess.spawnSync(process.execPath, args, { cwd: temp, encoding: "utf8" });
    const snapshot = () =>
      files.map((file) => NodeFS.readFileSync(NodePath.join(temp, file), "utf8"));
    const initial = snapshot();
    const version = readChangelogVersion()!;
    expect(run("scripts/check-versions.ts", version).status).toBe(0);

    const next = "987.6.5-rc.1";
    const wrongTag = run("scripts/check-versions.ts", next);
    expect(wrongTag.status).toBe(1);
    expect(wrongTag.stdout).toContain("Cargo.lock (hobotnica-desktop)");
    expect(run("scripts/release-bump.mjs", "01.2.3").status).toBe(1);
    expect(run("scripts/release-bump.mjs", "1.2.3-012").status).toBe(1);
    const dryRun = run("scripts/release-bump.mjs", next, "--dry-run");
    expect(dryRun.status).toBe(0);
    expect(dryRun.stdout).toContain("Would update apps/server/package.json");
    expect(snapshot()).toEqual(initial);

    const bump = run("scripts/release-bump.mjs", next);
    expect(bump.status, bump.stderr).toBe(0);
    expect(bump.stdout).toContain(`Add ## [${next}]`);
    expect(run("scripts/check-versions.ts", next).status).toBe(1);
    const changelog = initial
      .at(-1)!
      .replace("## [Unreleased]", `## [Unreleased]\n\n## [${next}] - 2026-11-29`);
    NodeFS.writeFileSync(NodePath.join(temp, "CHANGELOG.md"), changelog);
    expect(run("scripts/check-versions.ts", next).status).toBe(0);
  } finally {
    NodeFS.rmSync(temp, { recursive: true, force: true });
  }
});
