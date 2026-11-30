import * as NodeChildProcess from "node:child_process";
import * as NodeTimersPromises from "node:timers/promises";

const MISSING_RUN_GRACE_MS = 5 * 60_000;
const ACTIVE_STATUSES = new Set(["in_progress", "queued", "waiting", "requested", "pending"]);

export function decideReleaseGate(runs, commit, elapsedMs) {
  const latest = runs
    .filter((run) => run.headSha === commit && run.headBranch === "main" && run.event === "push")
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.databaseId - a.databaseId)[0];

  if (!latest) {
    return elapsedMs < MISSING_RUN_GRACE_MS
      ? { state: "wait", message: `Waiting for CI on main for ${commit}.` }
      : {
          state: "fail",
          message: `No CI push run found for ${commit}. Please push the tagged commit to main first.`,
        };
  }

  const message = `CI run ${latest.status}/${latest.conclusion || "pending"}: ${latest.url}`;
  if (ACTIVE_STATUSES.has(latest.status)) return { state: "wait", message };
  if (latest.status === "completed" && latest.conclusion === "success")
    return { state: "pass", message };
  return { state: "fail", message };
}

async function main(commit) {
  const started = Date.now();
  for (;;) {
    const runs = JSON.parse(
      NodeChildProcess.execFileSync(
        "gh",
        [
          "run",
          "list",
          "--workflow",
          "ci.yml",
          "--branch",
          "main",
          "--event",
          "push",
          "--commit",
          commit,
          "--json",
          "headSha,headBranch,event,createdAt,databaseId,status,conclusion,url",
        ],
        { encoding: "utf8" },
      ),
    );
    const result = decideReleaseGate(runs, commit, Date.now() - started);
    if (result.state === "fail") {
      console.error(result.message);
      process.exitCode = 1;
      return;
    }
    console.log(result.message);
    if (result.state === "pass") return;
    await NodeTimersPromises.setTimeout(30_000);
  }
}

if (import.meta.main) await main(process.argv[2]);
