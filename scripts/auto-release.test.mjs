import { describe, expect, it } from "vite-plus/test";
import {
  compareSemver,
  decideAutoRelease,
  decideDesktop,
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
    expect(decide({ tagCommit: older })).toMatchObject({ sha: older, createTag: false });
  });

  it("uses the latest desktop history when this run skipped Test Desktop", () => {
    const { state: input, calls } = state({
      desktopTriggering: "skipped",
      desktopHistory: [
        { sha, conclusion: "skipped", desktopCommit: false },
        { sha: older, conclusion: "success", desktopCommit: true },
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
          { sha, conclusion: "skipped", desktopCommit: false },
          { sha: older, conclusion: "failure", desktopCommit: true },
        ],
      }),
    ).toEqual({
      action: "fail",
      reason: `Test Desktop concluded failure on ${older}. Fix desktop CI before releasing v1.2.0.`,
    });
  });

  it("does not tag when desktop is red", () => {
    const { state: input, calls } = state({ desktopTriggering: "failure" });
    expect(decideAutoRelease(input).action).toBe("fail");
    expect(calls).not.toContain("tagCommit");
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
        { sha, conclusion: "skipped", desktopCommit: false },
        { sha: older, conclusion: "success", desktopCommit: false },
        { sha: oldest, conclusion: "failure", desktopCommit: true },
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
      decideDesktop("skipped", () => [{ sha: older, conclusion: "pending", desktopCommit: false }]),
    ).toEqual({ ok: false, reason: `Test Desktop concluded pending on ${older}.` });
  });

  it("fails when the last apps/desktop commit has no green run", () => {
    expect(
      decideDesktop("skipped", () => [
        { sha, conclusion: "skipped", desktopCommit: false },
        { sha: older, conclusion: null, desktopCommit: true },
        { sha: oldest, conclusion: "success", desktopCommit: false },
      ]),
    ).toEqual({
      ok: false,
      reason: `No green Test Desktop run since apps/desktop last changed in ${older}.`,
    });
  });

  it("fails when history runs out", () => {
    expect(
      decideDesktop("skipped", () => [{ sha, conclusion: null, desktopCommit: false }]).ok,
    ).toBe(false);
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
