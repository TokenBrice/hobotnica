import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { decideReleaseGate } from "../.github/scripts/release-gate.mjs";

const commit = "tagged-commit";
const parent = "parent-commit";
const run = {
  id: 2,
  head_sha: commit,
  head_branch: "main",
  event: "push",
  created_at: "2026-11-29T23:10:00Z",
  status: "completed",
  conclusion: "success",
  html_url: "https://github.com/example/repo/actions/runs/2",
};
const older = { ...run, id: 1, created_at: "2026-11-29T23:00:00Z" };
const parentRun = { ...run, id: 10, head_sha: parent, created_at: "2026-11-29T22:00:00Z" };

// `desktop` maps a run ID to its Test Desktop conclusion; `desktopChange` is what
// desktopHistory() reports for the parent commit.
function gate({ runs = [run], onMain = true, desktop = { 2: "success" }, desktopChange = null }) {
  const calls = [];
  const result = decideReleaseGate(commit, {
    ciRuns: (sha) => {
      calls.push(`runs ${sha}`);
      return runs;
    },
    isOnMain: () => {
      calls.push("isOnMain");
      return onMain;
    },
    desktopConclusion: ({ id }) => {
      calls.push(`desktop ${id}`);
      return desktop[id] ?? null;
    },
    *history(target, conclusionAt) {
      calls.push(`history ${target}`);
      yield { sha: target, conclusion: conclusionAt(target), desktopChange: null };
      yield {
        sha: parent,
        conclusion: desktopChange ? null : conclusionAt(parent),
        desktopChange,
      };
    },
  });
  return { result, calls };
}

describe("release CI gate", () => {
  it("passes the latest main push for the tagged commit without reading desktop history", () => {
    const newer = { ...run, id: 3, created_at: "2026-11-29T23:30:00Z", conclusion: "failure" };
    const { result, calls } = gate({
      runs: [
        older,
        run,
        { ...newer, head_sha: "another-commit" },
        { ...newer, event: "pull_request" },
        { ...newer, head_branch: "topic" },
      ],
    });
    expect(result).toEqual({ ok: true, message: expect.stringContaining(run.html_url) });
    expect(calls).toEqual([`runs ${commit}`, "isOnMain", "desktop 2"]);
  });

  it.each(["failure", "cancelled", "timed_out", "action_required", "stale", "skipped"])(
    "fails a latest %s run despite an older success",
    (conclusion) => {
      const { result, calls } = gate({ runs: [older, { ...run, conclusion }] });
      expect(result).toEqual({ ok: false, message: expect.stringContaining(run.html_url) });
      expect(calls).toEqual([`runs ${commit}`]);
    },
  );

  it.each(["in_progress", "queued", "waiting", "requested", "pending"])(
    "fails a latest %s run instead of waiting for it",
    (status) => {
      const { result } = gate({ runs: [older, { ...run, status, conclusion: null }] });
      expect(result).toEqual({
        ok: false,
        message: expect.stringContaining("Dispatch the release again once CI has passed."),
      });
    },
  );

  it("fails a commit without a CI push run on main", () => {
    expect(gate({ runs: [{ ...run, head_sha: "wrong" }] }).result).toEqual({
      ok: false,
      message: expect.stringContaining("No CI push run found for tagged-commit"),
    });
  });

  it("fails a commit that is no longer on main", () => {
    const { result, calls } = gate({ onMain: false });
    expect(result).toEqual({ ok: false, message: "tagged-commit is not on main." });
    expect(calls).not.toContain("desktop 2");
  });

  it("rejects green CI that skipped Test Desktop after a red desktop run", () => {
    const { result } = gate({
      runs: [run, parentRun],
      desktop: { 2: "skipped", 10: "failure" },
    });
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining(`Test Desktop concluded failure on ${parent}.`),
    });
  });

  it("passes green CI that skipped Test Desktop after a green desktop run", () => {
    const { result } = gate({
      runs: [run, parentRun],
      desktop: { 2: "skipped", 10: "success" },
    });
    expect(result).toEqual({
      ok: true,
      message: expect.stringContaining(`Test Desktop last ran green on ${parent}.`),
    });
  });

  it("rejects a skipped Test Desktop when the covering run has not finished", () => {
    const { result } = gate({
      runs: [run, { ...parentRun, status: "in_progress", conclusion: null }],
      desktop: { 2: "skipped", 10: "success" },
    });
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining(`Test Desktop concluded pending on ${parent}.`),
    });
  });

  it("rejects a skipped Test Desktop when no run covers the latest desktop change", () => {
    const { result } = gate({
      runs: [run, parentRun],
      desktop: { 2: "skipped", 10: "success" },
      desktopChange: commit,
    });
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining(
        `No green Test Desktop run since ${commit} changed desktop inputs.`,
      ),
    });
  });

  it("publishes only on dispatch and gives the gate main's full history", () => {
    const workflow = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../.github/workflows/release.yml"),
      "utf8",
    );
    const triggers = /^on:\n((?: {2}.*\n)+)/m.exec(workflow)?.[1];
    expect(triggers?.match(/^ {2}\S+/gm)).toEqual(["  workflow_dispatch:"]);
    const verifierCheckout = /- name: Checkout trusted verifier from main\n([\s\S]*?)\n\n/.exec(
      workflow,
    )?.[1];
    expect(verifierCheckout).toMatch(/^ {10}ref: main$/m);
    // desktopHistory() walks first-parent commits, so a shallow clone would hide desktop changes.
    expect(verifierCheckout).toMatch(/^ {10}fetch-depth: 0$/m);
  });
});
