import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { writeCheckChangedProject } from "./testFixtures/checkChangedProject.ts";

const hook = NodePath.join(import.meta.dirname, "..", ".vite-hooks", "pre-push");
const ZERO = "0".repeat(40);
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// A vp stand-in that records its arguments and runs the project's real check-changed.ts,
// whose steps run a stub Vite+. $EDIT_BEFORE_CHECK lands after the hook's cleanliness check.
const STUB_VP = `#!/bin/sh
echo "$*" >> "$VP_RECORD"
case "$EDIT_BEFORE_CHECK" in
  edit) echo edited >> state ;;
  untracked) : > patch ;;
esac
shift 2
exec "$NODE" scripts/check-changed.ts "$@"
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
  const records = NodePath.join(dir, "records");
  const emptyConfig = NodePath.join(dir, "empty.gitconfig");
  for (const path of [work, bin, hooks, records]) NodeFS.mkdirSync(path);
  writeCheckChangedProject(work);
  NodeFS.writeFileSync(emptyConfig, "");
  NodeFS.writeFileSync(NodePath.join(bin, "vp"), STUB_VP, { mode: 0o755 });
  NodeFS.copyFileSync(hook, NodePath.join(hooks, "pre-push"));
  NodeFS.chmodSync(NodePath.join(hooks, "pre-push"), 0o755);
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("GIT_") && !["HUSKY", "VP_GIT_HOOKS"].includes(name),
      ),
    ),
    PATH: `${bin}${NodePath.delimiter}${process.env.PATH}`,
    NODE: process.execPath,
    VP_RECORD: record,
    RECORDS: records,
    CHECK_CHANGED_CONCURRENCY: "4",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = (
    command: string,
    args: ReadonlyArray<string>,
    input?: string,
    extraEnv: Record<string, string> = {},
  ) =>
    NodeChildProcess.spawnSync(command, args, {
      cwd: work,
      encoding: "utf8",
      env: { ...env, ...extraEnv },
      input,
    });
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
    git("add", ".");
    git("commit", "-m", state);
    return git("rev-parse", "HEAD");
  };
  return {
    work,
    git,
    commit,
    checkChanged: () => run("vp", ["run", "check:changed"]),
    push: (...args: Array<string>) => run("git", ["push", "--porcelain", "origin", ...args]),
    pushWith: (extraEnv: Record<string, string>, ...args: Array<string>) =>
      run("git", ["push", "--porcelain", "origin", ...args], undefined, extraEnv),
    // Paths the stub Vite+ was asked to format, across every check:changed run.
    formatted: () =>
      NodeFS.readdirSync(records).flatMap((file) => {
        const { args } = JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8"));
        return args[0] === "fmt" ? args.slice(3) : [];
      }),
    hook: (input: string, extraEnv: Record<string, string> = {}) =>
      run("sh", [NodePath.join(hooks, "pre-push"), "origin", remote], input, extraEnv),
    bin,
    dir,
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

// The hook needs sh.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(".vite-hooks/pre-push", () => {
  it("checks a first push against the empty tree and later ones against the remote's commit", () => {
    const repo = project();
    const first = repo.commit("one");
    const initial = repo.push("main");
    expect(initial.status, initial.stderr).toBe(0);
    expect(initial.stdout + initial.stderr).toMatch(/check:changed: \d+ files since 4b825dc642cb/);
    expect(repo.formatted()).toEqual(expect.arrayContaining(["scripts/check-changed.ts", "state"]));
    const second = repo.commit("two");
    const update = repo.push("main");
    expect(update.status, update.stderr).toBe(0);
    expect(update.stdout + update.stderr).toContain("check:changed: 1 files since");
    expect(repo.calls()).toEqual([
      `run check:changed --exact-base ${EMPTY_TREE}`,
      `run check:changed --exact-base ${first}`,
    ]);
    expect(repo.remoteMain()).toBe(second);
  });

  it("reuses the default check's passing result when the hook checks the exact remote base", () => {
    const repo = project();
    const first = repo.commit("one");
    expect(repo.push("main").status).toBe(0);
    const second = repo.commit("two");
    const warm = repo.checkChanged();
    expect(warm.status, warm.stdout + warm.stderr).toBe(0);
    expect(warm.stdout).toContain("pass  format");
    const formatted = repo.formatted();
    const push = repo.pushWith({ FAIL_STEP: "fmt" }, "main");
    expect(push.status, push.stdout + push.stderr).toBe(0);
    expect(push.stdout + push.stderr).toContain("Nothing changed since the last passing run.");
    expect(repo.formatted()).toEqual(formatted);
    expect(repo.calls().slice(-2)).toEqual([
      "run check:changed",
      `run check:changed --exact-base ${first}`,
    ]);
    expect(repo.remoteMain()).toBe(second);
  });

  it("checks what a force push rewinds instead of finding no changes", () => {
    const repo = project();
    const first = repo.commit("one");
    expect(repo.push("main").status).toBe(0);
    const second = repo.commit("two");
    expect(repo.push("main").status).toBe(0);
    repo.git("reset", "--quiet", "--hard", first);
    const rewind = repo.pushWith({ FAIL_STEP: "fmt" }, "--force", "main");
    expect(rewind.status).not.toBe(0);
    expect(rewind.stdout + rewind.stderr).toContain("check:changed: 1 files since");
    expect(rewind.stdout + rewind.stderr).toContain("FAIL  format");
    expect(repo.calls().at(-1)).toBe(`run check:changed --exact-base ${second}`);
    expect(repo.remoteMain()).toBe(second);
  });

  it("blocks a push to main when a check fails", () => {
    const repo = project();
    const good = repo.commit("good");
    expect(repo.push("main").status).toBe(0);
    repo.commit("bad");
    const result = repo.pushWith({ FAIL_STEP: "fmt" }, "main");
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("FAIL  format");
    expect(repo.remoteMain()).toBe(good);
  });

  it.each(["edit", "untracked"])(
    "blocks a push to main when an %s lands after the hook's cleanliness check",
    (edit) => {
      const repo = project();
      const good = repo.commit("good");
      expect(repo.push("main").status).toBe(0);
      repo.commit("next");
      const result = repo.pushWith({ EDIT_BEFORE_CHECK: edit }, "main");
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("HEAD or the working tree changed while check:changed ran");
      expect(repo.remoteMain()).toBe(good);
    },
  );

  it("refuses a push to main whose remote commit is not in this clone", () => {
    const repo = project();
    repo.commit("one");
    const head = repo.git("rev-parse", "HEAD");
    const result = repo.hook(`refs/heads/main ${head} refs/heads/main ${"d".repeat(40)}\n`);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("run git fetch");
    expect(repo.calls()).toEqual([]);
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
    expect(repo.calls()).toEqual([`run check:changed --exact-base ${EMPTY_TREE}`]);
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
    expect(repo.calls()).toEqual([
      `run check:changed --exact-base ${EMPTY_TREE}`,
      `run check:changed --exact-base ${first}`,
    ]);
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

  it("fails closed when git status fails even when invoked without sh -e", () => {
    const repo = project();
    const head = repo.commit("one");
    const stubBin = NodePath.join(repo.dir, "fail-git-bin");
    NodeFS.mkdirSync(stubBin);
    const realGit = NodeChildProcess.execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    NodeFS.writeFileSync(
      NodePath.join(stubBin, "git"),
      `#!/bin/sh
if [ "$1" = "status" ]; then
  echo "fatal: simulated git status failure" >&2
  exit 128
fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const result = repo.hook(`refs/heads/main ${head} refs/heads/main ${ZERO}\n`, {
      PATH: `${stubBin}${NodePath.delimiter}${repo.bin}${NodePath.delimiter}${process.env.PATH}`,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("simulated git status failure");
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
