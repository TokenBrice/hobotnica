// Refuses to publish a tag unless CI, including Test Desktop, vouches for its commit on main.
import { decideDesktop, desktopHistory, ghPages, isAncestorIn } from "./auto-release.mjs";

const fail = (message) => ({ ok: false, message });

const latestMainPush = (runs, commit) =>
  runs
    .filter((run) => run.head_sha === commit && run.head_branch === "main" && run.event === "push")
    .toSorted((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id)[0];

// The lookups are functions so a decision only pays for the API calls it needs.
export function decideReleaseGate(commit, { ciRuns, isOnMain, desktopConclusion, history }) {
  const latest = latestMainPush(ciRuns(commit), commit);
  if (!latest)
    return fail(`No CI push run found for ${commit}. Push the tagged commit to main first.`);

  const ci = `CI run ${latest.status}/${latest.conclusion || "pending"}: ${latest.html_url}`;
  if (latest.status !== "completed")
    return fail(`${ci}\nDispatch the release again once CI has passed.`);
  if (latest.conclusion !== "success") return fail(ci);
  if (!isOnMain(commit)) return fail(`${commit} is not on main.`);

  // CI is green when Test Desktop was skipped, so an earlier run has to cover the commit then.
  const desktop = decideDesktop(desktopConclusion(latest), () =>
    history(commit, (sha) => {
      const run = latestMainPush(ciRuns(sha), sha);
      if (!run) return null;
      return run.status === "completed" ? desktopConclusion(run) : "pending";
    }),
  );
  return { ok: desktop.ok, message: `${ci}\n${desktop.reason}` };
}

function main(commit) {
  const actions = `repos/${process.env.GITHUB_REPOSITORY}/actions`;
  const { ok, message } = decideReleaseGate(commit, {
    ciRuns: (sha) =>
      ghPages(
        `${actions}/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=100`,
        "workflow_runs",
      ),
    isOnMain: (sha) => isAncestorIn(".", sha, "HEAD"),
    desktopConclusion: (run) =>
      ghPages(`${actions}/runs/${run.id}/jobs?per_page=100`, "jobs").find(
        (job) => job.name === "Test Desktop",
      )?.conclusion ?? null,
    history: (target, conclusionAt) => desktopHistory(".", target, conclusionAt),
  });
  if (ok) {
    console.log(message);
    return;
  }
  console.error(message);
  process.exitCode = 1;
}

if (import.meta.main) main(process.argv[2]);
