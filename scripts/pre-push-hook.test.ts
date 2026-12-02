// @effect-diagnostics nodeBuiltinImport:off - Pushes to a bare repository through the real hook.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { afterEach, describe, expect, it } from "vite-plus/test";

const hook = NodePath.join(import.meta.dirname, "..", ".vite-hooks", "pre-push");
const ZERO = "0".repeat(40);

// A vp stand-in: records its arguments, and fails like a real check would when the
// checked-out tree is broken, unless an untracked patch file papers over it.
const STUB_VP = `#!/bin/sh
echo "$*" >> "$VP_RECORD"
if grep -q broken state && [ ! -e patch ]; then echo "check failed" >&2; exit 1; fi
`;

const projects: Array<string> = [];
afterEach(() => {
  for (const dir of projects.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function project() {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-pre-push-")),
  );
  projects.push(dir);
  const work = NodePath.join(dir, "work");
  const remote = NodePath.join(dir, "remote.git");
  const bin = NodePath.join(dir, "bin");
  const hooks = NodePath.join(dir, "hooks");
  const record = NodePath.join(dir, "vp-calls");
  const emptyConfig = NodePath.join(dir, "empty.gitconfig");
  for (const path of [work, bin, hooks]) NodeFS.mkdirSync(path);
  NodeFS.writeFileSync(emptyConfig, "");
  NodeFS.writeFileSync(NodePath.join(bin, "vp"), STUB_VP, { mode: 0o755 });
  NodeFS.copyFileSync(hook, NodePath.join(hooks, "pre-push"));
  NodeFS.chmodSync(NodePath.join(hooks, "pre-push"), 0o755);
  const env = {
    ...Object.fromEntries(
      Object.entries(NodeProcess.env).filter(
        ([name]) => !name.startsWith("GIT_") && !["HUSKY", "VP_GIT_HOOKS"].includes(name),
      ),
    ),
    PATH: `${bin}${NodePath.delimiter}${NodeProcess.env.PATH}`,
    VP_RECORD: record,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = (command: string, args: ReadonlyArray<string>, input?: string) =>
    NodeChildProcess.spawnSync(command, args, { cwd: work, encoding: "utf8", env, input });
  const git = (...args: Array<string>) => {
    const result = run("git", args);
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  NodeChildProcess.execFileSync("git", ["init", "--bare", "--initial-branch=main", remote], {
    env,
  });
  git("init", "--initial-branch=main");
  git("config", "core.hooksPath", hooks);
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  git("remote", "add", "origin", remote);
  const commit = (state: string) => {
    NodeFS.writeFileSync(NodePath.join(work, "state"), `${state}\n`);
    git("add", "state");
    git("commit", "-m", state);
    return git("rev-parse", "HEAD");
  };
  return {
    work,
    git,
    commit,
    push: (...args: Array<string>) => run("git", ["push", "--porcelain", "origin", ...args]),
    hook: (input: string) =>
      run("sh", ["-e", NodePath.join(hooks, "pre-push"), "origin", remote], input),
    remoteMain: () =>
      run("git", [
        "--git-dir",
        remote,
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/main",
      ]).stdout.trim(),
    calls: () =>
      NodeFS.existsSync(record)
        ? NodeFS.readFileSync(record, "utf8").split("\n").filter(Boolean)
        : [],
  };
}

describe(".vite-hooks/pre-push", () => {
  it("checks a clean main push against the remote's previous commit", () => {
    const repo = project();
    const first = repo.commit("one");
    const initial = repo.push("main");
    expect(initial.status, initial.stderr).toBe(0);
    const second = repo.commit("two");
    const update = repo.push("main");
    expect(update.status, update.stderr).toBe(0);
    expect(repo.calls()).toEqual(["run check:changed", `run check:changed ${first}`]);
    expect(repo.remoteMain()).toBe(second);
  });

  it.each([
    {
      label: "an uncommitted edit",
      mask: (work: string) => NodeFS.writeFileSync(NodePath.join(work, "state"), "fixed\n"),
    },
    {
      label: "an untracked file",
      mask: (work: string) => NodeFS.writeFileSync(NodePath.join(work, "patch"), ""),
    },
  ])("refuses a broken commit to main masked by $label", ({ mask }) => {
    const repo = project();
    const good = repo.commit("good");
    expect(repo.push("main").status).toBe(0);
    repo.commit("broken");
    mask(repo.work);
    const result = repo.push("main");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("uncommitted or untracked files");
    expect(repo.calls()).toEqual(["run check:changed"]);
    expect(repo.remoteMain()).toBe(good);
  });

  it("refuses to push a commit other than HEAD to main", () => {
    const repo = project();
    const good = repo.commit("good");
    expect(repo.push("main").status).toBe(0);
    repo.git("switch", "--quiet", "-c", "other");
    repo.commit("broken");
    repo.git("switch", "--quiet", "main");
    const result = repo.push("other:main");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("because HEAD is");
    expect(repo.remoteMain()).toBe(good);
  });

  it("checks main once when one push also sends a branch, a tag, and a deletion", () => {
    const repo = project();
    const first = repo.commit("one");
    repo.git("branch", "stale");
    expect(repo.push("main", "stale").status).toBe(0);
    repo.git("branch", "feature");
    repo.git("tag", "v1");
    const second = repo.commit("two");
    const result = repo.push("main", "feature", "v1", ":stale");
    expect(result.status, result.stderr).toBe(0);
    expect(repo.calls()).toEqual(["run check:changed", `run check:changed ${first}`]);
    expect(repo.remoteMain()).toBe(second);
  });

  it.each([
    { label: "no refs", input: "" },
    {
      label: "a feature branch, a tag, and a deletion of main",
      input: [
        `refs/heads/feature ${"a".repeat(40)} refs/heads/feature ${ZERO}`,
        `refs/tags/v1 ${"b".repeat(40)} refs/tags/v1 ${ZERO}`,
        `(delete) ${ZERO} refs/heads/main ${"c".repeat(40)}`,
        "",
      ].join("\n"),
    },
  ])("skips $label without checking, even from a dirty tree", ({ input }) => {
    const repo = project();
    repo.commit("one");
    NodeFS.writeFileSync(NodePath.join(repo.work, "patch"), "");
    const result = repo.hook(input);
    expect(result.status, result.stderr).toBe(0);
    expect(repo.calls()).toEqual([]);
  });

  it("skips a feature branch push", () => {
    const repo = project();
    repo.commit("broken");
    repo.git("switch", "--quiet", "-c", "feature");
    NodeFS.writeFileSync(NodePath.join(repo.work, "patch"), "");
    const result = repo.push("feature");
    expect(result.status, result.stderr).toBe(0);
    expect(repo.calls()).toEqual([]);
  });
});
