// Decides whether a green CI run on main should tag and publish its version.
// The check job runs this read-only; tag-and-dispatch acts on its outputs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA = /^[0-9a-f]{40}$/;
const DESKTOP_JOB = "Test Desktop";
const DESKTOP_HISTORY_LIMIT = 200;
const MAX_BUFFER = 16 * 1024 * 1024;
export const RELEASES_JQ = "[.[] | {tag_name, draft, prerelease}]";
// Changes to these paths make CI run Test Desktop (see ci-changes.cjs).
const DESKTOP_INPUTS = ["apps/desktop", "rust-toolchain.toml", ".github/workflows/ci.yml"];

export function parseSemver(version) {
  const match = typeof version === "string" ? SEMVER.exec(version) : null;
  if (!match) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((identifier) => /^0\d+$/.test(identifier))) return null;
  return { core: [match[1], match[2], match[3]].map(BigInt), prerelease };
}

export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) throw new Error(`Cannot compare ${a} with ${b}`);
  for (let index = 0; index < 3; index++) {
    if (left.core[index] !== right.core[index])
      return left.core[index] < right.core[index] ? -1 : 1;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0)
    return Math.sign(right.prerelease.length - left.prerelease.length);
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    const x = left.prerelease[index];
    const y = right.prerelease[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

// Only stable, published releases compete for GitHub's "latest" badge.
export function isLatestRelease(version, releases) {
  if (parseSemver(version)?.prerelease.length !== 0) return false;
  return releases
    .filter((release) => !release.isDraft && !release.isPrerelease)
    .map((release) => release.tagName.replace(/^v/, ""))
    .filter((other) => parseSemver(other))
    .every((other) => compareSemver(version, other) >= 0);
}

// history() yields desktopHistory() entries for the release commit.
export function decideDesktop(triggering, history) {
  if (triggering === "success") return { ok: true, reason: "Test Desktop passed in this CI run." };
  if (triggering !== "skipped")
    return { ok: false, reason: `Test Desktop concluded ${triggering ?? "without a result"}.` };
  for (const { sha, conclusion, desktopChange } of history()) {
    if (desktopChange)
      return {
        ok: false,
        reason: `No green Test Desktop run since ${desktopChange} changed desktop inputs.`,
      };
    if (conclusion === "success")
      return { ok: true, reason: `Test Desktop last ran green on ${sha}.` };
    if (conclusion !== null && conclusion !== "skipped")
      return { ok: false, reason: `Test Desktop concluded ${conclusion} on ${sha}.` };
  }
  return { ok: false, reason: "No green Test Desktop run found in recent main history." };
}

// Walks first-parent commits from target back, newest first. A run at a commit
// only vouches for target when no desktop input changed between them, so
// desktopChange names the newest such change (a side branch merged later
// counts) and the walk never asks for that commit's conclusion.
export function* desktopHistory(dir, target, conclusionAt) {
  const commits = git(dir, [
    "rev-list",
    "--first-parent",
    `--max-count=${DESKTOP_HISTORY_LIMIT}`,
    target,
  ]);
  for (const sha of commits.split("\n").filter(Boolean)) {
    const desktopChange =
      git(dir, ["rev-list", "-1", `${sha}..${target}`, "--", ...DESKTOP_INPUTS]) || null;
    yield { sha, conclusion: desktopChange ? null : conclusionAt(sha), desktopChange };
  }
}

const skip = (reason) => ({ action: "skip", reason });
const fail = (reason) => ({ action: "fail", reason });

// Every lookup is a function so a decision only pays for the API calls it needs.
export function decideAutoRelease(state) {
  const { trigger } = state;
  if (trigger.runEvent !== "push") return skip(`CI ran for ${trigger.runEvent}, not a push.`);
  if (trigger.headBranch !== "main") return skip(`CI ran on ${trigger.headBranch}, not main.`);
  if (trigger.headRepository !== trigger.repository)
    return skip(`CI ran for ${trigger.headRepository}, not ${trigger.repository}.`);
  if (trigger.conclusion !== "success")
    return skip(`CI concluded ${trigger.conclusion ?? "without a result"}.`);
  const sha = trigger.headSha;
  if (!SHA.test(sha ?? "")) return fail(`Invalid commit SHA ${sha}.`);

  const version = state.version("head");
  const mainVersion = state.version("main");
  if (!parseSemver(version)) return fail(`check-versions failed at ${sha}.`);
  if (!parseSemver(mainVersion)) return fail("check-versions failed at the tip of main.");
  if (version !== mainVersion)
    return skip(`${sha} has version ${version}, but main is at ${mainVersion}.`);
  if (!state.isAncestor(sha)) return skip(`${sha} is not on main.`);

  const tag = `v${version}`;
  const release = state.release(tag);
  if (release?.isDraft)
    return fail(`Release ${tag} exists as a draft; publish or delete it before releasing.`);
  if (release) return { action: "noop", reason: `Release ${tag} is already published.` };

  // An existing tag is released as is, so it must be on main and desktop CI must vouch for it.
  const tagCommit = state.tagCommit(tag);
  if (tagCommit && tagCommit !== sha && !state.isAncestor(tagCommit)) {
    return fail(`Existing tag ${tag} (${tagCommit}) does not point to an ancestor of main.`);
  }
  const target = tagCommit ?? sha;
  const desktop = decideDesktop(target === sha ? state.desktopTriggering() : "skipped", () =>
    state.desktopHistory(target),
  );
  if (!desktop.ok) return fail(`${desktop.reason} Fix desktop CI before releasing ${tag}.`);

  return {
    action: "release",
    reason: tagCommit
      ? `Tag ${tag} already points at ${tagCommit}; publishing its release.`
      : `Tagging ${sha} as ${tag} and publishing it.`,
    tag,
    sha: target,
    createTag: tagCommit === null,
    latest: isLatestRelease(version, state.publishedReleases()),
  };
}

export function releaseOutputs(decision) {
  const release = decision.action === "release";
  return {
    should_release: String(release),
    should_create_tag: String(release && decision.createTag),
    tag: decision.tag ?? "",
    sha: decision.sha ?? "",
    latest: String(release && decision.latest),
  };
}

function run(command, args, options = {}) {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function gh(path, { allowMissing = false } = {}) {
  const result = run("gh", ["api", path]);
  if (result.status === 0) return JSON.parse(result.stdout);
  if (allowMissing && /HTTP 404/.test(result.stderr)) return null;
  throw new Error(`gh api ${path} failed: ${result.stderr.trim()}`);
}

export function ghPages(path, key = null, jq = null, runner = run) {
  const args = ["api", "--paginate"];
  if (jq) args.push("--jq", jq);
  else args.push("--slurp");
  args.push(path);
  const result = runner("gh", args);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`gh api ${path} failed: ${result.stderr.trim()}`);
  const pages = jq
    ? result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : JSON.parse(result.stdout);
  return pages.flatMap((page) => (key ? page[key] : page));
}

function git(dir, args) {
  const result = run("git", ["-C", dir, ...args]);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

export function isAncestorIn(dir, ancestor, descendant, runner = run) {
  const result = runner("git", ["-C", dir, "merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(
    `git merge-base --is-ancestor ${ancestor} ${descendant} failed: ${result.stderr?.trim() || `exit ${result.status ?? result.signal}`}`,
  );
}

export function checkVersionsFromMain(mainDir, targetDir, env = process.env, runner = run) {
  const verifier = NodePath.resolve(mainDir, "scripts/check-versions.ts");
  const resolvedTarget = NodePath.resolve(targetDir);
  const result = runner(process.execPath, [verifier, "--root", resolvedTarget], {
    cwd: mainDir,
    // Candidate files are read as data by main's trusted verifier; GH_TOKEN is still stripped.
    env: { PATH: env.PATH ?? "" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) console.error(result.stdout, result.stderr);
  return result.status === 0 ? result.stdout.trim() : null;
}

function liveState(env) {
  const repo = env.GITHUB_REPOSITORY;
  const mainDir = env.MAIN_DIR ?? ".";
  const candidateDir = env.CANDIDATE_DIR ?? "candidate";
  const newest = (runs) =>
    runs.toSorted((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id)[0];
  const desktopConclusion = (ciRun) => {
    if (ciRun.status !== "completed") return "pending";
    const jobs = ghPages(`repos/${repo}/actions/runs/${ciRun.id}/jobs?per_page=100`, "jobs");
    return jobs.find((job) => job.name === DESKTOP_JOB)?.conclusion ?? null;
  };

  const ciPushRuns = (commit) =>
    ghPages(
      `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${commit}&event=push&branch=main&per_page=100`,
      "workflow_runs",
    );

  let ciRun;
  let trigger;
  if (env.EVENT_NAME === "workflow_dispatch") {
    const sha = env.INPUT_SHA ?? "";
    ciRun = SHA.test(sha) ? newest(ciPushRuns(sha)) : undefined;
    trigger = {
      runEvent: ciRun?.event ?? "push",
      headBranch: ciRun?.head_branch ?? "main",
      headRepository: ciRun?.head_repository?.full_name ?? repo,
      conclusion: ciRun?.status === "completed" ? ciRun.conclusion : null,
      headSha: sha,
      repository: repo,
    };
  } else {
    ciRun = { id: env.RUN_ID, status: "completed" };
    trigger = {
      runEvent: env.RUN_EVENT,
      headBranch: env.RUN_HEAD_BRANCH,
      headRepository: env.RUN_HEAD_REPOSITORY,
      conclusion: env.RUN_CONCLUSION,
      headSha: env.RUN_HEAD_SHA,
      repository: repo,
    };
  }
  const sha = trigger.headSha;
  let releases;
  const listReleases = () =>
    (releases ??= ghPages(`repos/${repo}/releases?per_page=100`, null, RELEASES_JQ));

  return {
    trigger,
    version(ref) {
      return checkVersionsFromMain(mainDir, ref === "head" ? candidateDir : mainDir, env);
    },
    isAncestor: (commit = sha) => isAncestorIn(mainDir, commit, "HEAD"),
    release(tag) {
      const release = listReleases().find((candidate) => candidate.tag_name === tag);
      return release ? { isDraft: release.draft } : null;
    },
    tagCommit(tag) {
      const ref = gh(`repos/${repo}/git/ref/tags/${tag}`, { allowMissing: true });
      if (!ref) return null;
      return ref.object.type === "tag"
        ? gh(`repos/${repo}/git/tags/${ref.object.sha}`).object.sha
        : ref.object.sha;
    },
    desktopTriggering: () => desktopConclusion(ciRun),
    desktopHistory: (target) =>
      desktopHistory(mainDir, target, (commit) => {
        const latest = newest(ciPushRuns(commit));
        return latest ? desktopConclusion(latest) : null;
      }),
    publishedReleases: () =>
      listReleases().map((release) => ({
        tagName: release.tag_name,
        isDraft: release.draft,
        isPrerelease: release.prerelease,
      })),
  };
}

if (import.meta.main) {
  const [flag, arg] = process.argv.slice(2);
  if (flag === "--is-latest") {
    if (!arg) {
      console.error("Usage: node .github/scripts/auto-release.mjs --is-latest <tag>");
      process.exitCode = 1;
    } else {
      const repo = process.env.GITHUB_REPOSITORY;
      if (!repo) throw new Error("GITHUB_REPOSITORY is required for --is-latest");
      const releases = ghPages(`repos/${repo}/releases?per_page=100`, null, RELEASES_JQ).map(
        (release) => ({
          tagName: release.tag_name,
          isDraft: release.draft,
          isPrerelease: release.prerelease,
        }),
      );
      console.log(String(isLatestRelease(arg.replace(/^v/, ""), releases)));
    }
  } else {
    const decision = decideAutoRelease(liveState(process.env));
    console.log(`${decision.action}: ${decision.reason}`);
    const outputs = Object.entries(releaseOutputs(decision)).map(
      ([key, value]) => `${key}=${value}`,
    );
    if (process.env.GITHUB_OUTPUT)
      NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, `${outputs.join("\n")}\n`);
    console.log(outputs.join("\n"));
    if (decision.action === "fail") process.exitCode = 1;
  }
}
