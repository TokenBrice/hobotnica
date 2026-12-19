import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  cargoLock,
  cargoManifest,
  hasReleaseNotes,
  isReleaseVersion,
  jsonManifests,
  readChangelogVersion,
  releaseChangelog,
  releaseLinkVersion,
  rolloverVersion,
  unreleasedLinkBase,
} from "./check-versions.ts";

const repo = "https://github.com/example/repo";

const changelogFor = (version: string, unreleasedNotes = "### Fixed\n\n- Pending fix.\n\n") =>
  [
    "# Changelog",
    "",
    "## [Unreleased]",
    "",
    `${unreleasedNotes}## [${version}] - 2026-11-29`,
    "",
    "- Current release.",
    "",
    "## [0.0.1] - 2026-01-01",
    "",
    "- First release.",
    "",
    `[Unreleased]: ${repo}/compare/v${version}...HEAD`,
    `[${version}]: ${repo}/compare/v0.0.1...v${version}`,
    `[0.0.1]: ${repo}/releases/tag/v0.0.1`,
    "",
  ].join("\n");

describe("releaseChangelog", () => {
  it("moves the unreleased notes under the new release and links it", () => {
    expect(releaseChangelog(changelogFor("1.2.3"), "1.3.0", "2026-12-02")).toBe(
      [
        "# Changelog",
        "",
        "## [Unreleased]",
        "",
        "## [1.3.0] - 2026-12-02",
        "",
        "### Fixed",
        "",
        "- Pending fix.",
        "",
        "## [1.2.3] - 2026-11-29",
        "",
        "- Current release.",
        "",
        "## [0.0.1] - 2026-01-01",
        "",
        "- First release.",
        "",
        `[Unreleased]: ${repo}/compare/v1.3.0...HEAD`,
        `[1.3.0]: ${repo}/compare/v1.2.3...v1.3.0`,
        `[1.2.3]: ${repo}/compare/v0.0.1...v1.2.3`,
        `[0.0.1]: ${repo}/releases/tag/v0.0.1`,
        "",
      ].join("\n"),
    );
  });

  it("is idempotent and repairs a released version that is missing its link", () => {
    const released = releaseChangelog(changelogFor("1.2.3"), "1.3.0", "2026-12-02");
    expect(releaseChangelog(released, "1.3.0", "2027-01-01")).toBe(released);

    const unlinked = released
      .replace(
        `[Unreleased]: ${repo}/compare/v1.3.0...HEAD`,
        `[Unreleased]: ${repo}/compare/v1.2.3...HEAD`,
      )
      .replace(`[1.3.0]: ${repo}/compare/v1.2.3...v1.3.0\n`, "");
    expect(releaseChangelog(unlinked, "1.3.0", "2027-01-01")).toBe(released);
  });

  it("links a first release to its tag", () => {
    const changelog = `## [Unreleased]\n\n- Initial.\n\n[Unreleased]: ${repo}/compare/v0.0.0...HEAD\n`;
    expect(releaseChangelog(changelog, "0.1.0", "2026-12-02")).toBe(
      `## [Unreleased]\n\n## [0.1.0] - 2026-12-02\n\n- Initial.\n\n[Unreleased]: ${repo}/compare/v0.1.0...HEAD\n[0.1.0]: ${repo}/releases/tag/v0.1.0\n`,
    );
  });

  it("rejects changelogs it cannot release safely", () => {
    expect(() => releaseChangelog("# Changelog\n", "1.0.0", "2026-12-02")).toThrow(
      "no ## [Unreleased] heading",
    );
    expect(() =>
      releaseChangelog("## [Unreleased]\n\n## [0.1.0] - 2026-01-01\n", "1.0.0", "2026-12-02"),
    ).toThrow("[Unreleased]: <repo>/compare");
    expect(() => releaseChangelog(changelogFor("1.2.3"), "0.0.1", "2026-12-02")).toThrow(
      "already lists 0.0.1 below a newer release",
    );
  });
});

describe("hasReleaseNotes", () => {
  it("requires non-blank notes under the release heading", () => {
    expect(hasReleaseNotes(changelogFor("0.2.8"), "0.2.8")).toBe(true);
    expect(hasReleaseNotes(changelogFor("0.2.8"), "0.0.1")).toBe(true);
    expect(hasReleaseNotes(changelogFor("0.2.8"), "9.9.9")).toBe(false);
    const empty = changelogFor("0.2.8").replace("- Current release.", " \t");
    expect(hasReleaseNotes(empty, "0.2.8")).toBe(false);
    expect(hasReleaseNotes("## [0.2.8]\n\n- Notes.\n", "0.2.8")).toBe(true);
    expect(hasReleaseNotes("## [0.2.8]\r\n\r\n## [0.2.7]\r\n- Notes.\r\n", "0.2.8")).toBe(false);
  });
});

describe("changelog compare links", () => {
  it("accepts only links that compare a release with the release before it", () => {
    const changelog = changelogFor("1.2.3");
    expect(releaseLinkVersion(changelog, "1.2.3")).toBe("1.2.3");
    expect(releaseLinkVersion(changelog, "0.0.1")).toBe("0.0.1");
    expect(releaseLinkVersion(changelog, "9.9.9")).toBeUndefined();
    expect(
      releaseLinkVersion(
        changelog.replace("compare/v0.0.1...v1.2.3", "compare/v0.0.0...v1.2.3"),
        "1.2.3",
      ),
    ).toBeUndefined();
    expect(
      releaseLinkVersion(
        changelog.replace("compare/v0.0.1...v1.2.3", "releases/tag/v1.2.3"),
        "1.2.3",
      ),
    ).toBeUndefined();
    expect(
      releaseLinkVersion(changelog.replace(/^\[1\.2\.3\]:.*\n/m, ""), "1.2.3"),
    ).toBeUndefined();
  });

  it("reads the version the [Unreleased] link compares from", () => {
    expect(unreleasedLinkBase(changelogFor("1.2.3"))).toBe("1.2.3");
    expect(unreleasedLinkBase("[Unreleased]: https://example.com/releases\n")).toBeUndefined();
  });
});

describe("single-digit minor/patch rollover", () => {
  it("accepts single-digit minor and patch versions and rejects .10+ segments", () => {
    expect(isReleaseVersion("0.4.9")).toBe(true);
    expect(isReleaseVersion("0.5.0")).toBe(true);
    expect(isReleaseVersion("1.9.9")).toBe(true);
    expect(isReleaseVersion("987.6.5-rc.1")).toBe(true);

    expect(isReleaseVersion("0.4.10")).toBe(false);
    expect(isReleaseVersion("0.10.0")).toBe(false);
    expect(isReleaseVersion("1.2.10")).toBe(false);
    expect(isReleaseVersion("01.2.3")).toBe(false);
    expect(isReleaseVersion("1.2.3-012")).toBe(false);
  });

  it("rolls overflowing minor and patch segments upward", () => {
    expect(rolloverVersion("0.4.10")).toBe("0.5.0");
    expect(rolloverVersion("0.9.10")).toBe("1.0.0");
    expect(rolloverVersion("0.10.0")).toBe("1.0.0");
    expect(rolloverVersion("0.10.3")).toBe("1.0.0");
    expect(rolloverVersion("0.5.10-rc.1")).toBe("0.6.0-rc.1");
    expect(rolloverVersion("0.4.9")).toBe("0.4.9");
  });
});

it("validates release tags and bumps the manifests and changelog together", () => {
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-release-test-"));
  try {
    const files = [...jsonManifests, cargoManifest, cargoLock, "CHANGELOG.md"];
    for (const file of [...files, "scripts/check-versions.ts", "scripts/release-bump.mjs"]) {
      const target = NodePath.join(temp, file);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.copyFileSync(new URL(`../${file}`, import.meta.url), target);
    }
    const version = readChangelogVersion()!;
    const changelogPath = NodePath.join(temp, "CHANGELOG.md");
    NodeFS.writeFileSync(changelogPath, changelogFor(version));
    NodeFS.writeFileSync(NodePath.join(temp, "package.json"), '{"type":"module"}');
    const run = (...args: string[]) =>
      NodeChildProcess.spawnSync(process.execPath, args, { cwd: temp, encoding: "utf8" });
    const snapshot = () =>
      files.map((file) => NodeFS.readFileSync(NodePath.join(temp, file), "utf8"));
    const initial = snapshot();
    expect(run("scripts/check-versions.ts", version).status).toBe(0);

    const next = "987.6.5-rc.1";
    const wrongTag = run("scripts/check-versions.ts", next);
    expect(wrongTag.status).toBe(1);
    expect(wrongTag.stdout).toContain("Cargo.lock (hobotnica-desktop)");
    expect(wrongTag.stdout).toContain(`CHANGELOG.md ([${next}] compare link)`);
    expect(run("scripts/release-bump.mjs", "01.2.3").status).toBe(1);
    expect(run("scripts/release-bump.mjs", "1.2.3-012").status).toBe(1);
    const badPatch = run("scripts/release-bump.mjs", "0.4.10");
    expect(badPatch.status).toBe(1);
    expect(badPatch.stderr).toContain("use 0.5.0 instead of 0.4.10");
    const badMinor = run("scripts/release-bump.mjs", "0.10.0");
    expect(badMinor.status).toBe(1);
    expect(badMinor.stderr).toContain("use 1.0.0 instead of 0.10.0");
    const dryRun = run("scripts/release-bump.mjs", next, "--dry-run");
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).toContain("Would update apps/server/package.json");
    expect(dryRun.stdout).toContain(`Would update CHANGELOG.md to ${next}`);
    expect(snapshot()).toEqual(initial);

    const bump = run("scripts/release-bump.mjs", next);
    expect(bump.status, bump.stderr).toBe(0);
    expect(bump.stdout).toContain(`Updated CHANGELOG.md to ${next}`);
    expect(bump.stdout).not.toContain("no notes");
    const released = NodeFS.readFileSync(changelogPath, "utf8");
    expect(released).toMatch(
      new RegExp(
        `^## \\[Unreleased\\]\\n\\n## \\[${next.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}\\n\\n### Fixed$`,
        "m",
      ),
    );
    expect(released).toContain(`[Unreleased]: ${repo}/compare/v${next}...HEAD`);
    expect(released).toContain(`[${next}]: ${repo}/compare/v${version}...v${next}`);
    const check = run("scripts/check-versions.ts", next);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim()).toBe(next);

    const rerun = run("scripts/release-bump.mjs", next);
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(rerun.stdout).toBe("");

    const staleUnreleased = released.replace(
      `[Unreleased]: ${repo}/compare/v${next}...HEAD`,
      `[Unreleased]: ${repo}/compare/v${version}...HEAD`,
    );
    NodeFS.writeFileSync(changelogPath, staleUnreleased);
    const stale = run("scripts/check-versions.ts");
    expect(stale.status).toBe(1);
    expect(stale.stdout).toContain("CHANGELOG.md ([Unreleased] compare base)");

    NodeFS.writeFileSync(changelogPath, released.replace(/^\[987\.6\.5-rc\.1\]:.*\n/m, ""));
    expect(run("scripts/check-versions.ts").status).toBe(1);

    NodeFS.writeFileSync(changelogPath, changelogFor(next, "").replace("- Current release.\n", ""));
    const noNotes = run("scripts/check-versions.ts", next);
    expect(noNotes.status).toBe(1);
    expect(noNotes.stdout).toContain(`CHANGELOG.md ([${next}] release notes)`);

    NodeFS.writeFileSync(changelogPath, changelogFor(next, ""));
    const empty = run("scripts/release-bump.mjs", "987.6.6");
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toContain("CHANGELOG.md has no notes under ## [987.6.6]");

    const overflow = run("scripts/release-bump.mjs", "0.5.0");
    expect(overflow.status, overflow.stderr).toBe(0);
    NodeFS.writeFileSync(changelogPath, changelogFor("0.4.10"));
    const overflowCheck = run("scripts/check-versions.ts", "0.4.10");
    expect(overflowCheck.status).toBe(1);
    expect(overflowCheck.stderr).toContain("roll over 0.4.10 to 0.5.0");
  } finally {
    NodeFS.rmSync(temp, { recursive: true, force: true });
  }
});
