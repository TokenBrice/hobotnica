import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import { copyTemplateGitRepo } from "@hobotnica/provider-testing/templateGitRepo";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/codexIdentity.ts";
import * as SqliteTestkit from "./persistence/Sqlite.testkit.ts";
import {
  storageCleanupActivityAt,
  storageCleanupPullRequestMerged,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";
import {
  at,
  cleanupFixture,
  cleanupFixtureGitTemplate,
  cleanupTestLayer,
  DAY_MS,
  NOW_MS,
  runCleanupTest,
  shell,
  submoduleCleanupFixture,
} from "./storageCleanup.testkit.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { withTurnStartReservation, withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each(["running", "starting", "preparing", "waiting", "queued"] as const)(
    "retains a worktree while its thread is %s",
    (status) => {
      expect(
        storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while background work is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
          },
          NOW_MS,
          DEFAULT_SERVER_SETTINGS,
        ),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while a runtime request is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-1"),
              kind: "command",
              createdAt: at(0),
            },
          },
          NOW_MS,
          DEFAULT_SERVER_SETTINGS,
        ),
      ).toBe(false);
    },
  );

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), activeRunId: RunId.make("run") },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), latestUserMessageAt: at(-1_000) },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each([
    { name: "set to auto-resume", autoResume: true, resetIn: DAY_MS, idle: false },
    { name: "with recovery turned off", resetIn: DAY_MS, idle: true },
    { name: "auto-resuming after the reset", autoResume: true, resetIn: -1_000, idle: false },
    {
      name: "settled with an auto-resume pending",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    {
      name: "not yet armed by the recovery worker",
      armed: false,
      autoResumeSetting: true,
      resetIn: DAY_MS,
      idle: false,
    },
    {
      name: "not yet armed, auto-resume after reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -1_000,
      idle: false,
    },
    {
      name: "never armed because its reset is days overdue",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
    { name: "not armed with auto-resume off", armed: false, resetIn: DAY_MS, idle: true },
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({ autoResume = false, armed = true, autoResumeSetting = false, settled, resetIn, idle }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume } : null,
          },
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting },
        ),
      ).toBe(idle);
    },
  );

  it("uses V2 run activity instead of metadata refreshes for retention", () => {
    const thread = candidate();
    const runTime = at(-3 * DAY_MS);
    expect(
      storageCleanupActivityAt({ ...thread, latestRunCompletedAt: runTime, updatedAt: at(0) }),
    ).toBe(DateTime.toEpochMillis(runTime));
  });

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["was merged into its stack parent", { baseRef: "stack-parent" }],
    ["was merged without a reported head commit", { headSha: null }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
    ["was closed without merging", { state: "closed" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

it.live.each(["repository", "uppercase", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const nested = `${worktree}/dist/nested`;
        if (kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.sweepNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live("removes a worktree whose ignored folder holds a gitfile pointing nowhere", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      // Packages such as conda-forge's `referencing` ship a test suite's dangling gitlink.
      yield* fs.makeDirectory(`${worktree}/dist/suite`, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: ../.git/modules/x\n");
      const [entry] = (yield* service.sweepNow).entries;
      expect(entry?.reason).not.toBe("Contains a nested Git repository");
      expect(entry).toMatchObject({ outcome: "removed" });
      expect(yield* fs.exists(worktree)).toBe(false);
    }),
  ),
);

it.live("keeps a worktree whose gitfile target exists only with its trailing space", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      yield* fs.makeDirectory(`${worktree}/dist/suite/git `, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: git \n");
      const [entry] = (yield* service.sweepNow).entries;
      expect(entry).toMatchObject({ outcome: "kept", reason: "Contains a nested Git repository" });
    }),
  ),
);

it.live("inspects a pnpm store excluded from reclaimed bytes for nested repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
      setPolicy("tracked-changes");
      const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-store-" });
      const nested = `${worktree}/node_modules/.pnpm/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      yield* fs.writeFileString(
        `${worktree}/node_modules/.modules.yaml`,
        JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
      );
      const report = yield* service.sweepNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

it.live("keeps an ignored repository inside a registered submodule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, submodule, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      const nested = `${submodule}/dist/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      const report = yield* service.sweepNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

// Model an old install with 64 MiB allocated, independently of the host clock and filesystem.
const installedFixture = Effect.fnUntraced(function* (defaults = true) {
  yield* TestClock.setTime(NOW_MS);
  const fs = yield* FileSystem.FileSystem;
  let onWalk: Effect.Effect<void> = Effect.void;
  let onMove: Effect.Effect<void> = Effect.void;
  let touched = "";
  let cwd: string | undefined;
  const fixture = yield* cleanupFixture(
    defaults ? DEFAULT_SERVER_SETTINGS.storageCleanup : undefined,
  ).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      readDirectory: (target, options) =>
        target === "/proc" ? Effect.succeed(cwd ? ["42"] : []) : fs.readDirectory(target, options),
      stat: (target) =>
        target === "/proc/42"
          ? fs.stat("/proc").pipe(Effect.map((info) => ({ ...info, uid: Option.some(123) })))
          : fs.stat(target),
      readLink: (target) =>
        target === "/proc/42/cwd" && cwd ? Effect.succeed(cwd) : fs.readLink(target),
      rename: (from, to) =>
        fs
          .rename(from, to)
          .pipe(Effect.tap(() => (to.includes("/.hobotnica-prune-") ? onMove : Effect.void))),
      lstat: (target) =>
        Effect.gen(function* () {
          const info = yield* fs.lstat(target);
          const large = target.endsWith("/large.bin");
          if (large) yield* onWalk;
          return {
            ...info,
            mtime: Option.some(
              DateTime.toDateUtc(
                DateTime.makeUnsafe(target === touched ? NOW_MS : NOW_MS - 20 * DAY_MS),
              ),
            ),
            blocks: large ? Option.some(131072n) : info.blocks,
          };
        }),
    }),
    Effect.provideService(HostProcess.UserId, 123),
  );
  const { worktree } = fixture;
  const install = Effect.fnUntraced(function* (folder: string) {
    yield* fs.makeDirectory(folder + "/node_modules", { recursive: true });
    yield* fs.writeFileString(folder + "/node_modules/large.bin", "installed");
  });
  yield* install(worktree);
  yield* fs.writeFileString(worktree + "/tracked.txt", "local edit");
  return {
    ...fixture,
    install,
    onMeasure: (effect: Effect.Effect<void>) => {
      onWalk = effect;
    },
    onStage: (effect: Effect.Effect<void>) => {
      onMove = effect;
    },
    touch: (target: string) => {
      touched = target;
    },
    useDirectory: (target: string) => {
      cwd = target;
    },
  };
});

describe("idle worktree package cleanup", () => {
  it.effect(
    "prunes only ignored installs by default, keeping Git state, source, and external targets",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { fs, repo, worktree, service, command, install } = yield* installedFixture();
          yield* install(repo);
          yield* install(worktree + "/packages/a");
          yield* fs.symlink(repo, worktree + "/node_modules/link");
          yield* fs.writeFileString(worktree + "/notes.txt", "untracked");
          yield* fs.writeFileString(worktree + "/.env", "ignored");
          yield* fs.writeFileString(
            worktree + "/.gitignore",
            "node_modules/\n.env\n!fixtures/node_modules/\n",
          );
          yield* fs.makeDirectory(worktree + "/fixtures/node_modules", { recursive: true });
          yield* fs.writeFileString(worktree + "/fixtures/node_modules/.env", "private");
          yield* install(worktree + "/vendor");
          yield* command(worktree, ["add", "-f", "vendor"]);
          yield* command(worktree, ["commit", "-m", "vendor"]);
          yield* command(worktree, ["rm", "-r", "--cached", "vendor"]);
          yield* install(worktree + "/staged");
          yield* command(worktree, ["add", "-f", "staged"]);
          const status = () => command(worktree, ["status", "--porcelain"]);
          const before = (yield* status()).stdout;
          const report = yield* service.sweepNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: expect.stringContaining("node_modules"),
          });
          expect(report.bytesFreed).toBeGreaterThanOrEqual(128 * 1024 * 1024);
          expect(yield* fs.exists(worktree + "/node_modules")).toBe(false);
          expect(yield* fs.exists(worktree + "/packages/a/node_modules")).toBe(false);
          expect((yield* status()).stdout).toBe(before);
          expect(yield* fs.readFileString(worktree + "/tracked.txt")).toBe("local edit");
          for (const file of [
            "notes.txt",
            ".env",
            "fixtures/node_modules/.env",
            "vendor/node_modules/large.bin",
            "staged/node_modules/large.bin",
          ])
            expect(yield* fs.exists(worktree + "/" + file)).toBe(true);
          expect(yield* fs.readFileString(repo + "/node_modules/large.bin")).toBe("installed");
          expect((yield* service.sweepNow).bytesFreed).toBe(0);
        }),
      ),
  );

  it.effect("waits seven idle days without enabling full checkout removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, service, setThreads, command } = yield* installedFixture();
        yield* command(worktree, ["restore", "tracked.txt"]);
        setThreads([
          shell({
            branch: "feature",
            worktreePath: worktree,
            latestRunCompletedAt: at(-7 * DAY_MS),
          }),
        ]);
        yield* service.sweepNow;
        expect(yield* fs.exists(worktree + "/node_modules")).toBe(true);
        yield* TestClock.adjust("1 second");
        yield* service.sweepNow;
        expect(yield* fs.exists(worktree + "/node_modules")).toBe(false);
        expect(yield* fs.exists(worktree + "/tracked.txt")).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "active",
    "recent visit",
    "recent directory",
    "recent package",
    "session",
    "process",
    "locked",
    "off",
    "missing gitfile",
    "copied gitfile",
    "nested git",
    "bare git",
    "unignored",
    "symlink",
    "symlinked worktree",
    "main",
    "small",
  ] as const)("keeps packages for %s", (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* installedFixture();
        const { fs, worktree, repo, command, setThreads, service, install } = fixture;
        const thread = shell({ branch: "feature", worktreePath: worktree });
        let root = worktree;
        switch (scenario) {
          case "active":
            setThreads([{ ...thread, activeRunId: RunId.make("run") }]);
            break;
          case "recent visit":
            setThreads([{ ...thread, lastVisitedAt: at(-DAY_MS) }]);
            break;
          case "recent directory":
            fixture.touch(worktree);
            break;
          case "recent package":
            fixture.touch(worktree + "/node_modules/large.bin");
            break;
          case "session":
            fixture.setOpenSessionCwd(worktree);
            break;
          case "process":
            fixture.useDirectory(worktree + "/node_modules");
            break;
          case "locked":
            yield* command(repo, ["worktree", "lock", worktree]);
            break;
          case "off":
            fixture.setSettings({ worktreeCleanup: { mode: "off" } });
            break;
          case "missing gitfile":
            yield* fs.remove(worktree + "/.git");
            break;
          case "copied gitfile":
            root = worktree + "-copy";
            yield* fs.copy(worktree, root);
            setThreads([{ ...thread, worktreePath: root }]);
            break;
          case "nested git":
            yield* fs.writeFileString(worktree + "/node_modules/.git", "gitdir: missing");
            break;
          case "bare git":
            yield* command(worktree, ["init", "--bare", "node_modules/nested"]);
            break;
          case "unignored":
            yield* fs.writeFileString(worktree + "/.gitignore", "");
            break;
          case "symlink":
            yield* install(repo);
            yield* fs.remove(worktree + "/node_modules", { recursive: true });
            yield* fs.symlink(repo + "/node_modules", worktree + "/node_modules");
            break;
          case "symlinked worktree":
            yield* fs.symlink(worktree, worktree + "-link");
            setThreads([{ ...thread, worktreePath: worktree + "-link" }]);
            break;
          case "main":
            root = repo;
            yield* install(root);
            setThreads([{ ...thread, worktreePath: root, branch: "main" }]);
            break;
          case "small":
            yield* fs.rename(
              worktree + "/node_modules/large.bin",
              worktree + "/node_modules/small.bin",
            );
            break;
        }
        const report = yield* service.sweepNow;
        expect(report.bytesFreed).toBe(0);
        expect(
          yield* fs.readFileString(
            root + "/node_modules/" + (scenario === "small" ? "small.bin" : "large.bin"),
          ),
        ).toBe("installed");
      }),
    ),
  );

  it.effect("skips a held workspace lease and an overlapping turn startup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, service } = yield* installedFixture();
        const path = yield* Path.Path;
        yield* withWorkspaceLease(worktree, service.sweepNow);
        expect(yield* fs.exists(worktree + "/node_modules/large.bin")).toBe(true);
        yield* withTurnStartReservation(fs, path, worktree + "/node_modules", service.sweepNow);
        expect(yield* fs.exists(worktree + "/node_modules/large.bin")).toBe(true);
        yield* service.sweepNow;
        expect(yield* fs.exists(worktree + "/node_modules")).toBe(false);
      }),
    ),
  );

  it.effect("restores a staged install if a lock appears before deletion", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, repo, command, service, onStage } = yield* installedFixture();
        let staged = false;
        onStage(
          Effect.gen(function* () {
            staged = true;
            yield* command(repo, ["worktree", "lock", worktree]);
          }).pipe(Effect.orDie),
        );
        const report = yield* service.sweepNow;
        expect(staged).toBe(true);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.readFileString(worktree + "/node_modules/large.bin")).toBe("installed");
        expect(
          (yield* fs.readDirectory(worktree)).some((name) => name.startsWith(".hobotnica-prune-")),
        ).toBe(false);
      }),
    ),
  );

  it.effect.each([
    "switch",
    "merge",
    "lock",
    "new run",
    "recent install",
    "session",
    "stage",
    "nested git",
    "symlink",
  ] as const)("rechecks after a %s during measurement", (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* installedFixture(false);
        const { fs, worktree, repo, command, service } = fixture;
        let measured = false;
        if (scenario === "merge")
          yield* command(repo, ["commit", "--allow-empty", "-m", "main moved"]);
        fixture.onMeasure(
          Effect.gen(function* () {
            if (measured) return;
            measured = true;
            switch (scenario) {
              case "switch":
                yield* command(worktree, ["switch", "-c", "other"]);
                break;
              case "merge":
                yield* command(worktree, ["merge", "--no-ff", "--no-commit", "main"]);
                break;
              case "lock":
                yield* command(repo, ["worktree", "lock", worktree]);
                break;
              case "recent install":
                fixture.touch(worktree + "/node_modules");
                break;
              case "new run":
                fixture.setThreads([
                  shell({ worktreePath: worktree, branch: "feature", status: "running" }),
                ]);
                break;
              case "session":
                fixture.setOpenSessionCwd(worktree);
                break;
              case "stage":
                yield* command(worktree, ["add", "-f", "node_modules"]);
                break;
              case "nested git":
                yield* fs.writeFileString(worktree + "/node_modules/.git", "gitdir: elsewhere");
                break;
              case "symlink":
                yield* fs.rename(worktree + "/node_modules", repo + "/node_modules");
                yield* fs.symlink(repo + "/node_modules", worktree + "/node_modules");
                break;
            }
          }).pipe(Effect.orDie),
        );
        const report = yield* service.sweepNow;
        expect(measured).toBe(true);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.readFileString(worktree + "/node_modules/large.bin")).toBe("installed");
        expect(yield* fs.readFileString(worktree + "/tracked.txt")).toBe("local edit");
      }),
    ),
  );
});

it.effect("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setPolicy, setTaskFolders, setThreads, install } =
        yield* installedFixture(false);
      const trackedRepository = Effect.fnUntraced(function* (name: string) {
        const folder = `${repo}/dist/${name}`;
        yield* copyTemplateGitRepo(folder, cleanupFixtureGitTemplate);
        return { name, path: folder };
      });
      const api = yield* trackedRepository("api");
      const web = yield* trackedRepository("web");
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({ workspaceRoot: repo, thread: null }).pipe(
          Layer.provide(NodeCrypto.layer),
        ),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const store = Context.get(context, TaskFolderStore.TaskFolderStore);
      const plan = yield* taskFolders.plan({
        projectId: ProjectId.make("project-1"),
        forceTaskFolder: true,
      });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
      });
      const root = taskFolder.root;
      // Folders recorded before multi-repository worktrees were removed still list theirs.
      const repositories = [];
      for (const source of [api, web]) {
        const worktreePath = `${root}/dist/${source.name}`;
        yield* command(source.path, ["worktree", "add", "-q", "-b", "task", worktreePath, "main"]);
        repositories.push({ repositoryPath: source.path, worktreePath, name: source.name });
      }
      yield* store.put({ ...(yield* store.findContaining(root))!, repositories });
      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(`${root}/dist/api/tracked.txt`, "uncommitted\n");
      yield* install(root + "/dist/api");
      setTaskFolders(taskFolders);
      setThreads([shell({ branch: "task", worktreePath: root })]);

      const report = yield* service.sweepNow;

      expect(
        report.entries
          .filter((entry) => entry.path?.startsWith(root))
          .map(({ path, outcome, reason }) => ({ path, outcome, reason }))
          .toSorted((left, right) => left.path!.localeCompare(right.path!)),
      ).toEqual([
        { path: root, outcome: "kept", reason: "Holds a repository that was kept" },
        {
          path: `${root}/dist/api`,
          outcome: "kept",
          reason:
            "Has uncommitted changes (1 file). Deleted ignored node_modules to free disk space",
        },
        { path: `${root}/dist/web`, outcome: "removed", reason: expect.any(String) },
      ]);
      expect(
        report.entries.find((entry) => entry.path === `${root}/dist/web`)?.bytes,
      ).toBeGreaterThan(0);
      expect(yield* fs.readFileString(`${root}/dist/api/tracked.txt`)).toBe("uncommitted\n");
      expect(yield* fs.exists(`${root}/dist/api/node_modules`)).toBe(false);
      expect(yield* fs.exists(`${root}/dist/web`)).toBe(false);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      yield* command(`${root}/dist/api`, ["checkout", "--", "tracked.txt"]);
      setPolicy("tracked-changes");
      const checkout = `${root}/dist/api`;
      yield* fs.writeFileString(`${checkout}/.env`, "ignored task data\n");
      yield* fs.writeFileString(`${checkout}/notes.txt`, "untracked task data\n");
      yield* command(api.path, ["worktree", "lock", checkout]);
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === checkout),
      ).toMatchObject({
        outcome: "kept",
        reason: "Git worktree is locked",
      });
      expect(yield* fs.readFileString(`${checkout}/.env`)).toBe("ignored task data\n");
      expect(yield* fs.readFileString(`${checkout}/notes.txt`)).toBe("untracked task data\n");
      yield* command(api.path, ["worktree", "unlock", checkout]);
      // Git deletes the checkout, then fails on metadata it cannot delete.
      const adminDir = (yield* command(`${root}/dist/api`, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      const stuck = `${adminDir}/scratch`;
      yield* fs.makeDirectory(stuck);
      yield* fs.writeFileString(`${stuck}/f`, "x\n");
      yield* fs.chmod(stuck, 0o555);
      yield* Effect.addFinalizer(() => fs.chmod(stuck, 0o755).pipe(Effect.ignore));
      const second = yield* service.sweepNow;

      expect(second.entries.filter((entry) => entry.path?.startsWith(root))).toEqual(
        [`${root}/dist/api`, root].map((path) =>
          expect.objectContaining({ path, outcome: "kept" }),
        ),
      );
      expect(yield* fs.exists(`${root}/dist/api`)).toBe(false);
      // The checkout is gone, so the folder goes and only the record keeps the metadata in view.
      expect(
        (yield* service.sweepNow).entries.filter((entry) => entry.path?.startsWith(root)),
      ).toEqual(
        [
          { path: `${root}/dist/api`, outcome: "failed" },
          { path: root, outcome: "removed" },
        ].map((entry) => expect.objectContaining(entry)),
      );
      expect(yield* fs.exists(root)).toBe(false);
      yield* fs.chmod(stuck, 0o755);
      expect((yield* service.sweepNow).entries).toEqual([
        expect.objectContaining({ path: `${root}/dist/api`, outcome: "removed" }),
      ]);
      expect(yield* fs.exists(adminDir)).toBe(false);
      expect(yield* fs.readFileString(`${api.path}/tracked.txt`)).toBe("original\n");
    }),
  ),
);

it.live("removes clean submodules recursively, including deinitialized repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const { service, repo, worktree, submodule, command, recordSubmodules, setPolicy } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.tap(() => {
                  if (input.args[0] !== "clean") return Effect.void;
                  editedDuringClean = true;
                  return fs.writeFileString(`${input.cwd}/tracked.txt`, "late edit\n");
                }),
              ),
          }),
        );
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
      yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
      yield* command(submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      const legacy = `${worktree}/legacy`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
      yield* command(worktree, ["submodule", "add", repo, "legacy"]);
      expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "child",
      ]);
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      yield* command(legacy, [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=cleanup@example.test",
        "commit",
        "-am",
        "record legacy children",
      ]);
      yield* command(legacy, ["push", "origin", "HEAD:legacy"]);
      yield* command(legacy, ["submodule", "deinit", "stored"]);
      yield* recordSubmodules();
      yield* command(submodule, ["submodule", "deinit", "stored"]);
      const checkpoint = (yield* command(submodule, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "checkpoint",
      ])).stdout.trim();
      yield* command(submodule, [
        "update-ref",
        "refs/t3/orchestration-v2/checkpoints/test",
        checkpoint,
      ]);
      const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const report = yield* service.sweepNow;
      expect(editedDuringClean).toBe(false);
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.exists(admin)).toBe(false);
    }),
  ),
);

it.live("keeps nested submodule files protected by the current keep rule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      setPolicy("any-local-files");
      yield* fs.writeFileString(`${child}/.env`, "local secret\n");
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

      yield* fs.remove(`${child}/.env`);
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
      const report = yield* service.sweepNow;
      expect({
        outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/.env`))
          ? yield* fs.readFileString(`${child}/.env`)
          : null,
      }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });

      yield* fs.remove(`${child}/.env`);
      setPolicy("uncommitted-changes");
      yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
      const untrackedReport = yield* service.sweepNow;
      expect({
        outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/notes.txt`))
          ? yield* fs.readFileString(`${child}/notes.txt`)
          : null,
      }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
    }),
  ),
);

it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, recordSubmodules } =
        yield* submoduleCleanupFixture();
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, [
          "--git-dir",
          childGit,
          "rev-parse",
          "refs/heads/local-only",
        ])).stdout.trim(),
      ).toBe(local);
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
          .stdout,
      ).toBe("unpublished work\n");
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished work\n");
    }),
  ),
);

it.live("keeps submodules when stored repository metadata is malformed", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${childGit}/HEAD`, "not a ref\n");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "keep while the worktree stays\n");
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("inspected") });
      expect(yield* fs.exists(worktree)).toBe(true);
      expect(yield* fs.readFileString(`${childGit}/HEAD`)).toBe("not a ref\n");
      expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe(
        "keep while the worktree stays\n",
      );
    }),
  ),
);

it.live("preserves late tracked edits when submodules were never initialized", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture();
      const { service, fs, worktree, command } = fixture;
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      yield* fs.writeFileString(
        `${worktree}/.gitmodules`,
        '[submodule "module"]\n\tpath = module\n\turl = /unused\n',
      );
      yield* command(worktree, ["add", ".gitmodules"]);
      yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
      yield* command(worktree, ["commit", "-m", "record uninitialized module"]);
      yield* fs.makeDirectory(`${worktree}/module`);
      fixture.editBeforeRemoval();
      expect(
        (yield* service.sweepNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "failed" });
      expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
    }),
  ),
);

const encodeJson = (value: unknown): string => JSON.stringify(value);

describe("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each(["no subagents", "native subagent"] as const)(
    "removes a deleted thread's worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        const report = yield* fixture.service.sweepNow;
        expect(report.entries[0]).toMatchObject({
          threadId: owner.id,
          outcome: "removed",
          reason: "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("leaves a deleted owner's subagent on the owner's saved branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner)]);
      yield* fixture.command(fixture.worktree, ["switch", "-c", "renamed"]);
      expect((yield* fixture.service.sweepNow).entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Repository or branch changed",
      });
      // The deleted owner cannot follow, so moving its subagent would split their records.
      expect(fixture.threadBranches()).toEqual(["feature"]);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("applies the remaining subagent's rules when deletion cleanup is off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 8,
        worktreeOnDelete: false,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      const report = yield* fixture.service.sweepNow;
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: "removed",
        reason: "Inactive for 30 days",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: (
      startup: Effect.Success<typeof fixture.service.sweepNow>,
    ) => Effect.Effect<void> = () => Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      const [startup] = yield* fixture.service.sweeps.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runCollect,
      );
      yield* fixture.service.drain;
      yield* beforeStop(startup!);
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(fixture, owner.id, () =>
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once a live thread's session in it stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(fixture, child.id, (startup) =>
        Effect.sync(() => {
          expect(startup.entries[0]).toMatchObject({
            threadId: owner.id,
            outcome: "kept",
            reason: "Provider session is still open",
          });
          fixture.setSessionLive(false);
        }),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "retries a deleted thread's worktree kept for another reason when a session in it stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
        const reads = yield* stopSessionAfterStartupSweep(fixture, owner.id, (startup) =>
          Effect.gen(function* () {
            expect(startup.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Has uncommitted changes (1 file)",
            });
            yield* fixture.fs
              .writeFileString(`${fixture.worktree}/tracked.txt`, "original\n")
              .pipe(Effect.orDie);
          }),
        );
        expect(reads).toBeGreaterThan(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("does not sweep for a kept deleted worktree when a session elsewhere stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      fixture.setDeletedThreads([parent(fixture.worktree)]);
      fixture.setThreads([]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        ThreadId.make("thread-elsewhere"),
        undefined,
        fixture.repo,
      );
      expect(reads).toBe(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "does not sweep for a deleted thread whose cleanup effect failed when a session elsewhere stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        fixture.setOutboxStatus("failed");
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          ThreadId.make("thread-elsewhere"),
          (startup) =>
            Effect.sync(() => {
              expect(startup.entries[0]).toMatchObject({
                threadId: owner.id,
                outcome: "kept",
                reason: "Thread deletion is still pending",
              });
            }),
          fixture.repo,
        );
        expect(reads).toBe(0);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    ["an earlier turn that failed", "provider-turn.start", "failed", -2 * DAY_MS, true],
    ["a later title that failed", "thread-title.generate", "failed", 0, true],
    ["a detach that failed before the deletion", "provider-session.detach", "failed", -1, true],
    ["a detach the deletion enqueued that failed", "provider-session.detach", "failed", 0, false],
    ["a purge that failed", "thread-content.purge", "failed", 1, false],
    ["a turn that is still running", "provider-turn.start", "running", -2 * DAY_MS, false],
    ["cleanup that is still pending", "attachment.cleanup", "pending", 0, false],
  ] as const)(
    "decides whether %s keeps a deleted thread's worktree",
    ([, effectType, status, offsetMs, removed]) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const database = yield* SqlClient.SqlClient;
        let deletedRows: ReadonlyArray<unknown> = [];
        const stub = (strings: TemplateStringsArray, ...values: ReadonlyArray<never>) => {
          const query = strings.join("");
          return query.includes("SELECT status FROM orchestration_v2_effect_outbox")
            ? database(strings, ...values)
            : Effect.sync(() => (query.includes("t.deleted_at IS NOT NULL") ? deletedRows : []));
        };
        const fixture = yield* cleanupFixture(
          {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: true,
          },
          Object.assign(stub, { in: database.in }) as unknown as SqlClient.SqlClient,
        );
        const deletedAtMs = -DAY_MS;
        const owner = parent(fixture.worktree);
        fixture.setThreads([]);
        deletedRows = [
          {
            threadId: owner.id,
            projectId: owner.projectId,
            payload_json: encodeJson(owner),
            workspaceRoot: fixture.repo,
          },
        ];
        const createdAt = DateTime.formatIso(at(deletedAtMs + offsetMs));
        yield* database`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            available_at, created_at, updated_at
          ) VALUES (
            'effect:deleted-thread', 'command:deleted-thread', ${owner.id}, ${effectType},
            json_object('type', ${effectType}), ${status}, ${createdAt}, ${createdAt}, ${createdAt}
          )
        `;
        const report = yield* fixture.service.sweepNow;
        expect(report.entries[0]).toMatchObject({
          threadId: owner.id,
          outcome: removed ? "removed" : "kept",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(cleanupTestLayer, SqliteTestkit.layerMemory)),
      ),
  );

  it.effect(
    "removes a deleted thread's worktree when its session stops during the deletion's sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setThreads([]);
        const startupSwept = yield* Deferred.make<void>();
        const sessionChecked = yield* Deferred.make<void>();
        const delivered = yield* Deferred.make<void>();
        const deleted = {
          id: EventId.make("event:thread-deleted"),
          type: "thread.deleted",
          threadId: owner.id,
          occurredAt: at(0),
          payload: owner,
        } as unknown as OrchestrationV2DomainEvent;
        const stopped: OrchestrationV2DomainEvent = {
          id: EventId.make("event:session-stopped"),
          type: "provider-session.updated",
          threadId: owner.id,
          occurredAt: at(0),
          payload: {
            id: ProviderSessionId.make("session-1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "stopped",
            cwd: fixture.worktree,
            model: null,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: at(-DAY_MS),
            updatedAt: at(0),
            lastError: null,
          },
        };
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(startupSwept)).pipe(
            Stream.flatMap(() => Stream.make(deleted)),
            Stream.concat(Stream.fromEffect(Deferred.await(sessionChecked)).pipe(Stream.drain)),
            Stream.concat(Stream.make(stopped)),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
            ),
          ),
        );
        yield* fixture.service.sweeps.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        fixture.setDeletedThreads([owner]);
        fixture.setOpenSessionCwd(fixture.worktree);
        // The deletion's sweep sees the session live; it stops before that sweep publishes its result.
        fixture.setOnLiveCheck(
          Effect.gen(function* () {
            fixture.setOnLiveCheck(Effect.void);
            yield* Deferred.succeed(sessionChecked, undefined);
            yield* Deferred.await(delivered);
            fixture.setSessionLive(false);
          }),
        );
        yield* Deferred.succeed(startupSwept, undefined);
        yield* Deferred.await(delivered);
        yield* fixture.service.drain;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.sweepNow;
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  const insertThread = Effect.fnUntraced(function* (input: {
    readonly id: string;
    readonly projectId?: string;
    readonly payload: string;
    readonly deletedAt: DateTime.Utc | null;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const time = DateTime.formatIso(at(-30 * DAY_MS));
    const deletedAt = input.deletedAt === null ? null : DateTime.formatIso(input.deletedAt);
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json
      ) VALUES (
        ${input.id}, ${input.projectId ?? "project-1"}, 'Thread', ${time}, ${time}, ${deletedAt}, ${input.payload}
      )
    `;
  });

  it.effect.each([
    ["belongs elsewhere", "project-1", "other", "removed"],
    ["may own this checkout", "project-1", "own", "kept"],
    ["names no checkout in the same project", "project-1", "malformed", "kept"],
    ["names no checkout in another project", "project-2", "malformed", "removed"],
  ] as const)(
    "names an unreadable deleted thread that %s and cleans only unrelated worktrees",
    ([, projectId, record, outcome]) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, sql);
        for (const id of ["project-1", "project-2"])
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at
            ) VALUES (${id}, 'Project', ${fixture.repo}, '[]', '2026-01-01', '2026-01-01')
          `;
        const owner = parent(fixture.worktree);
        fixture.setThreads([]);
        yield* insertThread({ id: owner.id, payload: encodeJson(owner), deletedAt: at(-DAY_MS) });
        // A row that names no worktree cannot own one, so its damage does not matter.
        yield* insertThread({
          id: "without-worktree",
          payload: encodeJson({ worktreePath: null }),
          deletedAt: at(-DAY_MS),
        });
        const worktreePath = record === "own" ? fixture.worktree : `${fixture.worktree}-other`;
        yield* insertThread({
          id: "damaged",
          projectId,
          payload: record === "malformed" ? '{"worktreePath":' : encodeJson({ worktreePath }),
          deletedAt: at(-DAY_MS),
        });

        const report = yield* fixture.service.sweepNow;
        expect(report.entries).toMatchObject([
          {
            threadId: "damaged",
            outcome: "failed",
            reason: "The saved record of deleted thread damaged could not be read.",
            path: record === "malformed" ? null : worktreePath,
          },
          {
            threadId: owner.id,
            outcome,
            reason:
              outcome === "removed"
                ? "Thread was deleted"
                : "May belong to deleted thread damaged, which is unreadable",
          },
        ]);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(outcome === "kept");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(cleanupTestLayer, SqliteTestkit.layerMemory)),
      ),
  );

  it.effect("names the unreadable provider session that keeps a worktree", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const sql = yield* SqlClient.SqlClient;
      const fixture = yield* cleanupFixture(undefined, sql);
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_sessions (
          provider_session_id, provider, status, updated_at, payload_json
        ) VALUES ('damaged-session', 'codex', 'ready', '2026-01-01', '{}')
      `;
      expect((yield* fixture.service.sweepNow).entries).toMatchObject([
        {
          outcome: "failed",
          reason: "The saved record of provider session damaged-session could not be read.",
        },
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(cleanupTestLayer, SqliteTestkit.layerMemory)),
    ),
  );

  it.effect("prunes cleanup receipts a week after their caller or target is deleted", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const sql = yield* SqlClient.SqlClient;
      const fixture = yield* cleanupFixture(undefined, sql);
      fixture.setThreads([]);
      for (const [id, deletedAt] of [
        ["live", null],
        ["live-child", null],
        ["recent", at(-7 * DAY_MS)],
        ["expired", at(-7 * DAY_MS - 1)],
      ] as const)
        yield* insertThread({ id, payload: encodeJson({ worktreePath: null }), deletedAt });
      for (const [caller, target] of [
        ["live", "live-child"],
        ["live", "recent"],
        ["recent", "live-child"],
        ["live", "expired"],
        ["expired", "live-child"],
        // Without a thread row nothing proves the receipt is unused.
        ["unknown", "live-child"],
      ] as const)
        yield* sql`
          INSERT INTO worktree_cleanup_requests (
            caller_thread_id, client_request_id, target_thread_id, delete_branch
          ) VALUES (${caller}, ${`${caller}:${target}`}, ${target}, 0)
        `;
      yield* fixture.service.sweepNow;
      const receipts = yield* sql<{ id: string }>`
        SELECT client_request_id AS id FROM worktree_cleanup_requests ORDER BY id
      `;
      expect(receipts.map(({ id }) => id)).toEqual([
        "live:live-child",
        "live:recent",
        "recent:live-child",
        "unknown:live-child",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(cleanupTestLayer, SqliteTestkit.layerMemory)),
    ),
  );
});
