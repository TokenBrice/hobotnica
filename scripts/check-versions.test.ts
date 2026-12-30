import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  VERSION_MANIFESTS,
  cargoLock,
  cargoManifest,
  extractReleaseNotes,
  hasReleaseNotes,
  isReleaseVersion,
  jsonManifests,
  parseSemver,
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

    const malformed = released.replace(
      `[1.3.0]: ${repo}/compare/v1.2.3...v1.3.0`,
      `[1.3.0]: ${repo}/compare/v0.0.0...v1.3.0`,
    );
    expect(releaseChangelog(malformed, "1.3.0", "2027-01-01")).toBe(released);
  });

  const link = `[1.3.0]: ${repo}/compare/v1.2.3...v1.3.0`;
  it.each([
    ["a titled entry", `[1.3.0]: ${repo}/compare/v1.2.3...v1.3.0 "Title"`],
    ["a titled entry with a wrong target", `[1.3.0]: ${repo}/compare/v0.0.1...v1.3.0 "Title"`],
    ["an empty entry", "[1.3.0]:"],
    ["a malformed entry", "[1.3.0]: not a link"],
    ["identical duplicates", `${link}\n${link}`],
    ["a titled entry before a valid one", `[1.3.0]: https://example.com "Title"\n${link}`],
    ["a malformed entry after a valid one", `${link}\n[1.3.0]:`],
  ])("replaces %s with one compare link", (_label, footer) => {
    const released = releaseChangelog(changelogFor("1.2.3"), "1.3.0", "2026-12-02");
    const broken = released.replace(link, footer);
    expect(broken).not.toBe(released);
    const repaired = releaseChangelog(broken, "1.3.0", "2027-01-01");
    expect(repaired).toBe(released);
    expect(releaseChangelog(repaired, "1.3.0", "2027-01-01")).toBe(repaired);
  });

  it("consolidates separated duplicates without touching other versions", () => {
    const released = releaseChangelog(changelogFor("1.2.3"), "1.3.0", "2026-12-02");
    // "1x3y0" matches 1.3.0 only if the label's dots are left unescaped.
    const withNeighbor = `${released}[1x3y0]: ${repo}/other "Title"\n`;
    expect(releaseChangelog(`${withNeighbor}[1.3.0]: stale`, "1.3.0", "2027-01-01")).toBe(
      withNeighbor,
    );
    const unreleased = `[Unreleased]: ${repo}/compare/v1.3.0...HEAD\n`;
    const duplicated = released.replace(unreleased, `[Unreleased]: old "Title"\n${unreleased}`);
    expect(releaseChangelog(duplicated, "1.3.0", "2027-01-01")).toBe(released);
  });

  it("keeps CRLF line endings when repairing links", () => {
    const released = releaseChangelog(changelogFor("1.2.3"), "1.3.0", "2026-12-02");
    const crlf = released.replaceAll("\n", "\r\n");
    const broken = crlf.replace(link, `[1.3.0]: bad "Title"\r\n${link}`);
    expect(releaseChangelog(broken, "1.3.0", "2027-01-01")).toBe(crlf);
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

describe("extractReleaseNotes and hasReleaseNotes", () => {
  it("requires non-subheading notes and stops before next heading or footer links", () => {
    expect(hasReleaseNotes(changelogFor("0.2.8"), "0.2.8")).toBe(true);
    expect(hasReleaseNotes(changelogFor("0.2.8"), "0.0.1")).toBe(true);
    expect(hasReleaseNotes(changelogFor("0.2.8"), "9.9.9")).toBe(false);
    const empty = changelogFor("0.2.8").replace("- Current release.", " \t");
    expect(hasReleaseNotes(empty, "0.2.8")).toBe(false);
    expect(hasReleaseNotes("## [0.2.8]\n\n- Notes.\n", "0.2.8")).toBe(true);
    expect(hasReleaseNotes("## [0.2.8]\r\n\r\n## [0.2.7]\r\n- Notes.\r\n", "0.2.8")).toBe(false);
    expect(extractReleaseNotes("## [0.2.8]\r\n\r\n### Fixed\r\n\r\n- Bug.\r\n", "0.2.8")).toBe(
      "### Fixed\n\n- Bug.\n",
    );
    // Rejects subheading-only sections.
    expect(
      extractReleaseNotes("## [0.2.8] - 2026-12-01\n\n### Added\n\n### Fixed\n", "0.2.8"),
    ).toBe(null);
    // Stops before footer reference definitions and rejects footer-only sections.
    expect(
      extractReleaseNotes(`## [0.2.8]\n\n[0.2.8]: ${repo}/releases/tag/v0.2.8\n`, "0.2.8"),
    ).toBe(null);
    expect(
      extractReleaseNotes(
        `## [0.0.1] - 2026-01-01\r\n\r\n- First release.\r\n\r\n[0.0.1]: ${repo}/releases/tag/v0.0.1\r\n`,
        "0.0.1",
      ),
    ).toBe("- First release.\n");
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

  it("parses valid SemVer with core, prerelease, and build metadata", () => {
    expect(parseSemver("1.2.3-rc.1+build.7")).toEqual({
      core: [1n, 2n, 3n],
      prerelease: ["rc", "1"],
      build: "build.7",
    });
    expect(parseSemver("0.4.9")).toEqual({
      core: [0n, 4n, 9n],
      prerelease: [],
      build: undefined,
    });
    expect(parseSemver("01.2.3")).toBeNull();
    expect(parseSemver("1.2.3-01")).toBeNull();
    expect(parseSemver(" 1.2.3")).toBeNull();
    expect(VERSION_MANIFESTS).toEqual([...jsonManifests, cargoManifest, cargoLock, "CHANGELOG.md"]);
  });

  it("rolls overflowing minor and patch segments upward", () => {
    expect(rolloverVersion("0.4.10")).toBe("0.5.0");
    expect(rolloverVersion("0.9.10")).toBe("1.0.0");
    expect(rolloverVersion("0.10.0")).toBe("1.0.0");
    expect(rolloverVersion("0.10.3")).toBe("1.0.0");
    expect(rolloverVersion("0.5.10-rc.1")).toBe("0.6.0-rc.1");
    expect(rolloverVersion("1.2.10-rc.1+build.7")).toBe("1.3.0-rc.1+build.7");
    expect(rolloverVersion("0.4.9+meta.1")).toBe("0.4.9+meta.1");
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

it("validates and extracts notes from --root without executing candidate scripts", () => {
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-root-check-"));
  try {
    const candidate = NodePath.join(temp, "candidate");
    const files = [...jsonManifests, cargoManifest, cargoLock, "CHANGELOG.md"];
    for (const file of files) {
      const target = NodePath.join(candidate, file);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.copyFileSync(new URL(`../${file}`, import.meta.url), target);
    }
    const version = readChangelogVersion()!;
    NodeFS.writeFileSync(NodePath.join(candidate, "CHANGELOG.md"), changelogFor(version));
    // Poison candidate's own script; main's trusted verifier must ignore it.
    NodeFS.mkdirSync(NodePath.join(candidate, "scripts"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(candidate, "scripts/check-versions.ts"),
      'console.log("9.9.9"); process.exit(0);\n',
    );
    const trustedScript = NodePath.resolve(import.meta.dirname, "check-versions.ts");

    const ok = NodeChildProcess.spawnSync(
      process.execPath,
      [trustedScript, "--root", candidate, version],
      { encoding: "utf8" },
    );
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toBe(version);

    const mismatch = NodeChildProcess.spawnSync(
      process.execPath,
      [trustedScript, "--root", candidate, "9.9.9"],
      { encoding: "utf8" },
    );
    expect(mismatch.status).toBe(1);

    const notes = NodeChildProcess.spawnSync(
      process.execPath,
      [trustedScript, "--root", candidate, "--extract-notes", version],
      { encoding: "utf8" },
    );
    expect(notes.status, notes.stderr).toBe(0);
    expect(notes.stdout).toBe("- Current release.\n");

    const missingRoot = NodeChildProcess.spawnSync(
      process.execPath,
      [trustedScript, "--root", NodePath.join(temp, "does-not-exist")],
      { encoding: "utf8" },
    );
    expect(missingRoot.status).toBe(1);
    expect(missingRoot.stderr).toContain("Root directory does not exist");
  } finally {
    NodeFS.rmSync(temp, { recursive: true, force: true });
  }
});
