import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  RELEASES_JQ,
  checkVersionsFromMain,
  compareSemver,
  decideAutoRelease,
  decideDesktop,
  desktopHistory,
  ghPages,
  isAncestorIn,
  isLatestRelease,
  parseSemver,
  releaseOutputs,
} from "../.github/scripts/auto-release.mjs";

const sha = "a".repeat(40);
const older = "b".repeat(40);
const oldest = "c".repeat(40);

const published = (tagName, extra = {}) => ({
  tagName,
  isDraft: false,
  isPrerelease: false,
  ...extra,
});

function state(overrides = {}) {
  const calls = [];
  const track =
    (name, value) =>
    (...args) => {
      calls.push(name);
      return typeof value === "function" ? value(...args) : value;
    };
  const values = {
    trigger: {
      runEvent: "push",
      headBranch: "main",
      headRepository: "owner/repo",
      repository: "owner/repo",
      conclusion: "success",
      headSha: sha,
    },
    version: () => "1.2.0",
    isAncestor: true,
    release: null,
    tagCommit: null,
    desktopTriggering: "success",
    desktopHistory: [],
    publishedReleases: [published("v1.1.0")],
    ...overrides,
  };
  return {
    calls,
    state: {
      trigger: values.trigger,
      version: track("version", values.version),
      isAncestor: track("isAncestor", values.isAncestor),
      release: track("release", values.release),
      tagCommit: track("tagCommit", values.tagCommit),
      desktopTriggering: track("desktopTriggering", values.desktopTriggering),
      desktopHistory: track("desktopHistory", values.desktopHistory),
      publishedReleases: track("publishedReleases", values.publishedReleases),
    },
  };
}

const decide = (overrides) => decideAutoRelease(state(overrides).state);
const trigger = (overrides) => ({ ...state().state.trigger, ...overrides });

describe("auto-release eligibility", () => {
  it("tags and releases a green main push of a new version", () => {
    const { state: input, calls } = state();
    expect(decideAutoRelease(input)).toEqual({
      action: "release",
      reason: `Tagging ${sha} as v1.2.0 and publishing it.`,
      tag: "v1.2.0",
      sha,
      createTag: true,
      latest: true,
    });
    expect(calls).not.toContain("desktopHistory");
  });

  it.each([
    ["a pull request run", { runEvent: "pull_request" }, "not a push"],
    ["another branch", { headBranch: "topic" }, "not main"],
    ["a fork", { headRepository: "fork/repo" }, "not owner/repo"],
    ["a failed run", { conclusion: "failure" }, "CI concluded failure"],
    ["a cancelled run", { conclusion: "cancelled" }, "CI concluded cancelled"],
    ["a dispatch without a finished CI run", { conclusion: null }, "without a result"],
  ])("skips %s before any lookup", (_label, override, reason) => {
    const { state: input, calls } = state({ trigger: trigger(override) });
    expect(decideAutoRelease(input)).toEqual({
      action: "skip",
      reason: expect.stringContaining(reason),
    });
    expect(calls).toEqual([]);
  });

  it("fails on a malformed commit SHA", () => {
    expect(decide({ trigger: trigger({ headSha: "main" }) }).action).toBe("fail");
  });

  it("skips an old CI rerun whose version is behind main", () => {
    const result = decide({ version: (ref) => (ref === "head" ? "1.1.0" : "1.2.0") });
    expect(result).toEqual({
      action: "skip",
      reason: `${sha} has version 1.1.0, but main is at 1.2.0.`,
    });
  });

  it.each([
    ["head", (ref) => (ref === "head" ? null : "1.2.0"), `check-versions failed at ${sha}.`],
    [
      "main",
      (ref) => (ref === "head" ? "1.2.0" : null),
      "check-versions failed at the tip of main.",
    ],
  ])("fails when check-versions fails at %s", (_label, version, reason) => {
    expect(decide({ version })).toEqual({ action: "fail", reason });
  });

  it("skips a commit that is no longer on main", () => {
    const { state: input, calls } = state({ isAncestor: false });
    expect(decideAutoRelease(input)).toEqual({ action: "skip", reason: `${sha} is not on main.` });
    expect(calls).not.toContain("release");
  });

  it("does nothing when the release is already published", () => {
    const { state: input, calls } = state({ release: { isDraft: false } });
    expect(decideAutoRelease(input)).toEqual({
      action: "noop",
      reason: "Release v1.2.0 is already published.",
    });
    expect(calls).not.toContain("desktopTriggering");
    expect(calls).not.toContain("tagCommit");
  });

  it("fails loudly on a stray draft release", () => {
    expect(decide({ release: { isDraft: true } })).toEqual({
      action: "fail",
      reason: "Release v1.2.0 exists as a draft; publish or delete it before releasing.",
    });
  });

  it("publishes an existing tag without a release instead of tagging again", () => {
    expect(decide({ tagCommit: sha })).toMatchObject({
      action: "release",
      tag: "v1.2.0",
      sha,
      createTag: false,
    });
    expect(releaseOutputs(decide({ tagCommit: sha }))).toEqual({
      should_release: "true",
      should_create_tag: "false",
      tag: "v1.2.0",
      sha,
      latest: "true",
    });
  });

  it("releases the commit an existing tag points at", () => {
    expect(
      decide({
        tagCommit: older,
        desktopHistory: () => [{ sha: older, conclusion: "success", desktopChange: null }],
      }),
    ).toMatchObject({ sha: older, createTag: false });
  });

  it("fails before reading desktop history when an existing tag is not an ancestor of main", () => {
    const { state: input, calls } = state({
      tagCommit: older,
      isAncestor: (commit) => commit === sha,
    });
    expect(decideAutoRelease(input)).toEqual({
      action: "fail",
      reason: `Existing tag v1.2.0 (${older}) does not point to an ancestor of main.`,
    });
    expect(calls).not.toContain("desktopHistory");
  });

  it("checks desktop CI for an existing tag's commit, not the triggering commit", () => {
    const targets = [];
    const { state: input, calls } = state({
      tagCommit: older,
      desktopTriggering: "success",
      desktopHistory: (target) => {
        targets.push(target);
        return [
          { sha: older, conclusion: "skipped", desktopChange: null },
          { sha: oldest, conclusion: "failure", desktopChange: null },
        ];
      },
    });
    expect(decideAutoRelease(input)).toEqual({
      action: "fail",
      reason: `Test Desktop concluded failure on ${oldest}. Fix desktop CI before releasing v1.2.0.`,
    });
    expect(targets).toEqual([older]);
    expect(calls).not.toContain("desktopTriggering");
  });

  it("uses the latest desktop history when this run skipped Test Desktop", () => {
    const { state: input, calls } = state({
      desktopTriggering: "skipped",
      desktopHistory: [
        { sha, conclusion: "skipped", desktopChange: null },
        { sha: older, conclusion: "success", desktopChange: null },
      ],
    });
    expect(decideAutoRelease(input).action).toBe("release");
    expect(calls).toContain("desktopHistory");
  });

  it("blocks when desktop CI is red since apps/desktop last changed", () => {
    expect(
      decide({
        desktopTriggering: "skipped",
        desktopHistory: [
          { sha, conclusion: "skipped", desktopChange: null },
          { sha: older, conclusion: "failure", desktopChange: null },
        ],
      }),
    ).toEqual({
      action: "fail",
      reason: `Test Desktop concluded failure on ${older}. Fix desktop CI before releasing v1.2.0.`,
    });
  });

  it("does not tag when desktop is red", () => {
    const { state: input } = state({ desktopTriggering: "failure" });
    expect(decideAutoRelease(input).action).toBe("fail");
    expect(releaseOutputs(decideAutoRelease(input))).toEqual({
      should_release: "false",
      should_create_tag: "false",
      tag: "",
      sha: "",
      latest: "false",
    });
  });

  it.each([
    [[published("v1.1.0"), published("v1.0.0")], true],
    [[published("v1.3.0")], false],
    [[published("v1.2.0")], true],
    [[published("v1.3.0", { isDraft: true })], true],
    [[published("v1.3.0-rc.1", { isPrerelease: true })], true],
    [[published("v10.0.0"), published("v9.0.0")], false],
    [[], true],
  ])("marks the release latest only above every published release (%j)", (releases, latest) => {
    expect(decide({ publishedReleases: releases }).latest).toBe(latest);
  });

  it("never marks a prerelease latest", () => {
    expect(decide({ version: () => "2.0.0-rc.1" }).latest).toBe(false);
  });
});

describe("desktop verification", () => {
  it("passes on a green triggering run without reading history", () => {
    expect(
      decideDesktop("success", () => {
        throw new Error("history read");
      }).ok,
    ).toBe(true);
  });

  it.each(["failure", "cancelled", null])("fails a triggering %s", (conclusion) => {
    expect(decideDesktop(conclusion, () => []).ok).toBe(false);
  });

  it("stops reading history at the first decisive run", () => {
    const read = [];
    function* history() {
      for (const entry of [
        { sha, conclusion: "skipped", desktopChange: null },
        { sha: older, conclusion: "success", desktopChange: null },
        { sha: oldest, conclusion: "failure", desktopChange: null },
      ]) {
        read.push(entry.sha);
        yield entry;
      }
    }
    expect(decideDesktop("skipped", history)).toEqual({
      ok: true,
      reason: `Test Desktop last ran green on ${older}.`,
    });
    expect(read).toEqual([sha, older]);
  });

  it("fails a pending run in history", () => {
    expect(
      decideDesktop("skipped", () => [{ sha: older, conclusion: "pending", desktopChange: null }]),
    ).toEqual({ ok: false, reason: `Test Desktop concluded pending on ${older}.` });
  });

  it("fails when no green run covers the latest desktop change", () => {
    expect(
      decideDesktop("skipped", () => [
        { sha, conclusion: "skipped", desktopChange: null },
        { sha: older, conclusion: null, desktopChange: null },
        { sha: oldest, conclusion: null, desktopChange: older },
      ]),
    ).toEqual({
      ok: false,
      reason: `No green Test Desktop run since ${older} changed desktop inputs.`,
    });
  });

  it("fails when history runs out", () => {
    expect(
      decideDesktop("skipped", () => [{ sha, conclusion: null, desktopChange: null }]).ok,
    ).toBe(false);
  });
});

describe("desktop history", () => {
  // main: A - B ----- M - T   (B has a green desktop run; M merges side)
  //        \         /
  // side:   D -------         (D changes apps/desktop)
  function mergeGraph() {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-auto-release-"));
    const git = (...args) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        },
      ).trim();
    const commit = (file, message) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, file), `${message}\n`);
      git("add", file);
      git("commit", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    const a = commit("README.md", "A");
    const b = commit("src/b.ts", "B");
    git("checkout", "-q", "-b", "side", a);
    const d = commit("apps/desktop/src/main.rs", "D");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "M", "side");
    const m = git("rev-parse", "HEAD");
    const t = commit("src/t.ts", "T");
    return { dir, b, d, m, t, commit };
  }

  function walk(dir, target, conclusions) {
    const asked = [];
    const result = decideDesktop("skipped", () =>
      desktopHistory(dir, target, (commit) => {
        asked.push(commit);
        return conclusions[commit] ?? null;
      }),
    );
    return { result, asked };
  }

  it("rejects a green run from before a side branch's desktop change was merged", () => {
    const { dir, b, d, m, t } = mergeGraph();
    try {
      const { result, asked } = walk(dir, t, { [t]: "skipped", [m]: "skipped", [b]: "success" });
      expect(result).toEqual({
        ok: false,
        reason: `No green Test Desktop run since ${d} changed desktop inputs.`,
      });
      expect(asked).toEqual([t, m]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a green run that includes the latest desktop change", () => {
    const { dir, b, m, t, commit } = mergeGraph();
    try {
      expect(walk(dir, t, { [t]: "skipped", [m]: "success", [b]: "failure" }).result).toEqual({
        ok: true,
        reason: `Test Desktop last ran green on ${m}.`,
      });
      const toolchain = commit("rust-toolchain.toml", "toolchain");
      expect(walk(dir, toolchain, { [m]: "success" }).result).toEqual({
        ok: false,
        reason: `No green Test Desktop run since ${toolchain} changed desktop inputs.`,
      });
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SemVer ordering", () => {
  it.each([
    ["1.0.0", "1.0.0", 0],
    ["1.0.1", "1.0.0", 1],
    ["1.10.0", "1.9.0", 1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
    ["1.0.0-beta.2", "1.0.0-beta.11", -1],
    ["1.0.0-rc.1", "1.0.0-beta.11", 1],
    ["1.0.0+build.1", "1.0.0", 0],
    ["99999999999999999999.0.0", "99999999999999999998.0.0", 1],
  ])("compares %s with %s", (a, b, expected) => {
    expect(compareSemver(a, b)).toBe(expected);
    expect(compareSemver(b, a)).toBe(-expected || 0);
  });

  it("rejects invalid versions", () => {
    expect(parseSemver("01.0.0")).toBeNull();
    expect(parseSemver("1.0.0-01")).toBeNull();
    expect(parseSemver("v1.0.0")).toBeNull();
    expect(() => compareSemver("1.0", "1.0.0")).toThrow();
  });

  it("ignores invalid published tags when picking the latest release", () => {
    expect(isLatestRelease("1.0.0", [published("nightly"), published("v0.9.0")])).toBe(true);
  });
});

describe("release safety helpers", () => {
  it("projects paginated releases with --jq and propagates spawn errors in ghPages", () => {
    const calls = [];
    const page1 = JSON.stringify([
      { tag_name: "v1.0.0", draft: false, prerelease: false },
      { tag_name: "v1.1.0", draft: false, prerelease: false },
    ]);
    const page2 = JSON.stringify([{ tag_name: "v1.2.0-rc.1", draft: false, prerelease: true }]);
    const result = ghPages("repos/o/r/releases?per_page=100", null, RELEASES_JQ, (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0, stdout: `${page1}\n${page2}\n`, stderr: "" };
    });
    expect(calls).toEqual([
      ["gh", ["api", "--paginate", "--jq", RELEASES_JQ, "repos/o/r/releases?per_page=100"]],
    ]);
    expect(result).toEqual([
      { tag_name: "v1.0.0", draft: false, prerelease: false },
      { tag_name: "v1.1.0", draft: false, prerelease: false },
      { tag_name: "v1.2.0-rc.1", draft: false, prerelease: true },
    ]);
    expect(() =>
      ghPages("repos/o/r/releases?per_page=100", null, RELEASES_JQ, () => ({
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("ENOBUFS"),
      })),
    ).toThrow("ENOBUFS");
  });

  it("distinguishes git merge-base exit 0, 1, 128, and spawn errors in isAncestorIn", () => {
    expect(isAncestorIn(".", sha, "HEAD", () => ({ status: 0, stdout: "", stderr: "" }))).toBe(
      true,
    );
    expect(isAncestorIn(".", sha, "HEAD", () => ({ status: 1, stdout: "", stderr: "" }))).toBe(
      false,
    );
    expect(() =>
      isAncestorIn(".", sha, "HEAD", () => ({
        status: 128,
        stdout: "",
        stderr: "fatal: Not a valid commit name",
      })),
    ).toThrow("Not a valid commit name");
    expect(() =>
      isAncestorIn(".", sha, "HEAD", () => ({
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("ENOENT"),
      })),
    ).toThrow("ENOENT");
  });

  it("executes main's check-versions.ts with --root candidate and ignores poisoned candidate scripts", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-trusted-verifier-"));
    try {
      const mainDir = NodePath.resolve(import.meta.dirname, "..");
      const candidateDir = NodePath.join(temp, "candidate");
      for (const file of [
        "apps/server/package.json",
        "apps/cockpit/package.json",
        "packages/contracts/package.json",
        "apps/desktop/tauri.conf.json",
        "apps/desktop/Cargo.toml",
        "apps/desktop/Cargo.lock",
        "CHANGELOG.md",
      ]) {
        const target = NodePath.join(candidateDir, file);
        NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
        NodeFS.copyFileSync(NodePath.join(mainDir, file), target);
      }
      // Poisoned candidate script that always exits 0 with a fake version.
      NodeFS.mkdirSync(NodePath.join(candidateDir, "scripts"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(candidateDir, "scripts/check-versions.ts"),
        'console.log("9.9.9"); process.exit(0);\n',
      );
      const realVersion = JSON.parse(
        NodeFS.readFileSync(NodePath.join(mainDir, "apps/server/package.json"), "utf8"),
      ).version;
      expect(checkVersionsFromMain(mainDir, candidateDir, { PATH: process.env.PATH ?? "" })).toBe(
        realVersion,
      );
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("recomputes --is-latest at publish time against live releases", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-is-latest-"));
    try {
      const binDir = NodePath.join(temp, "bin");
      NodeFS.mkdirSync(binDir);
      NodeFS.writeFileSync(
        NodePath.join(binDir, "gh"),
        `#!/usr/bin/env node
console.log(JSON.stringify([
  { tag_name: "v0.6.1", draft: false, prerelease: false },
  { tag_name: "v0.7.0-rc.1", draft: false, prerelease: true },
]));
`,
        { mode: 0o755 },
      );
      const script = NodePath.resolve(import.meta.dirname, "../.github/scripts/auto-release.mjs");
      const env = {
        ...process.env,
        PATH: `${binDir}${NodePath.delimiter}${process.env.PATH ?? ""}`,
        GITHUB_REPOSITORY: "example/repo",
      };
      const olderTag = NodeChildProcess.spawnSync(
        process.execPath,
        [script, "--is-latest", "v0.6.0"],
        { encoding: "utf8", env },
      );
      expect(olderTag.status, olderTag.stderr).toBe(0);
      expect(olderTag.stdout.trim()).toBe("false");

      const newerTag = NodeChildProcess.spawnSync(
        process.execPath,
        [script, "--is-latest", "v0.6.2"],
        { encoding: "utf8", env },
      );
      expect(newerTag.status, newerTag.stderr).toBe(0);
      expect(newerTag.stdout.trim()).toBe("true");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  describe("draft release recheck step", () => {
    const page = (...releases) =>
      JSON.stringify(releases.map(([tag_name, draft]) => ({ tag_name, draft })));

    // Runs the step as GitHub's default Linux shell does: bash -e, without pipefail.
    function runCheckRelease(pages, ghStatus) {
      const workflow = NodeFS.readFileSync(
        NodePath.resolve(import.meta.dirname, "../.github/workflows/auto-release.yml"),
        "utf8",
      );
      const body = /^ {8}id: check_release\n {8}run: \|\n((?: {10}.*\n|\n)+)/m.exec(workflow)?.[1];
      expect(body).toBeDefined();
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-check-release-"));
      try {
        const binDir = NodePath.join(temp, "bin");
        const script = NodePath.join(temp, "step.sh");
        const output = NodePath.join(temp, "output");
        NodeFS.mkdirSync(binDir);
        NodeFS.writeFileSync(
          NodePath.join(binDir, "gh"),
          '#!/bin/sh\nprintf "%s" "$GH_PAGES"\nexit "$GH_STATUS"\n',
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(script, body.replace(/^ {10}/gm, ""));
        NodeFS.writeFileSync(output, "");
        const result = NodeChildProcess.spawnSync("bash", ["-e", script], {
          encoding: "utf8",
          env: {
            PATH: `${binDir}${NodePath.delimiter}${process.env.PATH ?? ""}`,
            GH_REPO: "example/repo",
            GH_PAGES: pages.map((entry) => `${entry}\n`).join(""),
            GH_STATUS: String(ghStatus),
            GITHUB_OUTPUT: output,
            TAG: "v1.2.0",
          },
        });
        return {
          status: result.status,
          stderr: result.stderr,
          output: NodeFS.readFileSync(output, "utf8"),
        };
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    }

    it.each([
      ["page 1", []],
      ["page 2", [page(["v1.1.0", false])]],
    ])("fails without an eligibility output when gh api fails on %s", (_label, pages) => {
      const result = runCheckRelease(pages, 1);
      expect(result.status).toBe(1);
      expect(result.output).toBe("");
    });

    it.each([
      ["no matching release", ["v1.0.0", false], "already_published=false\n"],
      ["a published release", ["v1.2.0", false], "already_published=true\n"],
    ])("reports %s on page 2", (_label, release, output) => {
      const result = runCheckRelease([page(["v1.1.0", false]), page(release)], 0);
      expect(result).toEqual({ status: 0, stderr: "", output });
    });

    it("fails on a draft on page 2", () => {
      const result = runCheckRelease([page(["v1.1.0", false]), page(["v1.2.0", true])], 0);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Release v1.2.0 exists as a draft");
      expect(result.output).toBe("");
    });
  });

  it.each([
    ["release.yml", "release-publish"],
    ["auto-release.yml", "auto-release"],
  ])("queues every pending %s job instead of evicting one", (file, group) => {
    const workflow = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../.github/workflows", file),
      "utf8",
    );
    const blocks = [...workflow.matchAll(/^ {4}concurrency:\n((?: {6}.*\n)+)/gm)].map(([, body]) =>
      body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#")),
    );
    expect(blocks).toEqual([[`group: ${group}`, "cancel-in-progress: false", "queue: max"]]);
  });

  it("enforces trusted release workflow invariants in release.yml and auto-release.yml", () => {
    const root = NodePath.resolve(import.meta.dirname, "..");
    const releaseYml = NodeFS.readFileSync(
      NodePath.join(root, ".github/workflows/release.yml"),
      "utf8",
    );
    const autoReleaseYml = NodeFS.readFileSync(
      NodePath.join(root, ".github/workflows/auto-release.yml"),
      "utf8",
    );
    expect(releaseYml).not.toContain("working-directory: candidate");
    expect(releaseYml).toContain('node scripts/check-versions.ts --root candidate "${TAG#v}"');
    expect(releaseYml).toContain(
      'node scripts/check-versions.ts --root candidate --extract-notes "${TAG#v}"',
    );
    expect(releaseYml).not.toContain("awk -v heading=");
    expect(releaseYml).toContain("commits/refs/tags/${tag}");
    expect(releaseYml).toContain("commits/refs/tags/${TAG}");
    expect(releaseYml).toContain("group: release-publish");
    expect(releaseYml).toContain("auto-release.mjs --is-latest");
    expect(autoReleaseYml).toContain("git/ref/tags/${TAG}");
  });
});
