import { describe, expect, it } from "vite-plus/test";
import { decideReleaseGate } from "../.github/scripts/release-gate.mjs";

const run = {
  databaseId: 2,
  headSha: "tagged-commit",
  headBranch: "main",
  event: "push",
  createdAt: "2026-11-29T23:10:00Z",
  status: "completed",
  conclusion: "success",
  url: "https://github.com/example/repo/actions/runs/2",
};
const older = { ...run, databaseId: 1, createdAt: "2026-11-29T23:00:00Z" };

describe("release CI gate", () => {
  it("passes the latest main push for the tagged commit", () => {
    const newer = { ...run, databaseId: 3, createdAt: "2026-11-29T23:30:00Z" };
    const result = decideReleaseGate(
      [
        older,
        run,
        { ...newer, headSha: "another-commit" },
        { ...newer, event: "pull_request" },
        { ...newer, headBranch: "topic" },
      ],
      run.headSha,
      0,
    );
    expect(result).toEqual({ state: "pass", message: expect.stringContaining(run.url) });
  });

  it.each(["failure", "cancelled", "timed_out", "action_required", "stale", "skipped"])(
    "fails a latest %s run despite an older success",
    (conclusion) => {
      const result = decideReleaseGate([older, { ...run, conclusion }], run.headSha, 0);
      expect(result).toEqual({ state: "fail", message: expect.stringContaining(run.url) });
    },
  );

  it.each(["in_progress", "queued", "waiting", "requested", "pending"])(
    "waits for a latest %s run past the missing-run grace period",
    (status) => {
      expect(
        decideReleaseGate([older, { ...run, status, conclusion: "" }], run.headSha, 300_000),
      ).toEqual({ state: "wait", message: expect.stringContaining(run.url) });
    },
  );

  it("gives a missing run five minutes to appear and excludes runs for other commits", () => {
    expect(decideReleaseGate([], run.headSha, 299_999).state).toBe("wait");
    expect(decideReleaseGate([{ ...run, headSha: "wrong" }], run.headSha, 300_000)).toEqual({
      state: "fail",
      message: expect.stringContaining("push the tagged commit to main first"),
    });
  });
});
