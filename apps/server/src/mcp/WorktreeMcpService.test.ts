import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  NodeId,
  type OrchestrationV2ServerCommand,
  EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WorktreeMcpHandoffInput,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitManager from "../git/GitManager.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { SourceControlProviderRegistry } from "../sourceControl/SourceControlProviderRegistry.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ServerConfig from "../config.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";

const environmentId = EnvironmentId.make("environment-worktree-test");
const threadId = ThreadId.make("thread-worktree-test");
const projectId = ProjectId.make("project-worktree-test");
const workspaceRoot = "/repo/project";

const makeScope = (
  capabilities: ReadonlySet<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-worktree-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-worktree-test",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities,
  issuedAt: 1,
});

interface ThreadFixture {
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}

const makeProjection = (overrides: ThreadFixture = {}): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Worktree test thread",
      runtimeMode: "full-access",
      interactionMode: "default",
      lineage: { parentThreadId: null, rootThreadId: threadId, relationshipToParent: null },
      branch: null,
      worktreePath: null,
      archivedAt: null,
      deletedAt: null,
      ...overrides,
    },
  }) as OrchestrationV2ThreadProjection;

const project: Project = {
  id: projectId,
  title: "Worktree test project",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} as Project;

interface HarnessOptions {
  readonly checkoutGit?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly git?: Partial<GitWorkflowService.GitWorkflowService["Service"]>;
  readonly thread?: ThreadFixture | null;
  readonly threadReadError?: "projection" | "dispatch";
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly currentBranch?: string | null;
  readonly notARepo?: boolean;
  readonly dirty?: boolean;
  readonly workspaceRoot?: string;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly projectNewWorktreesStartFromOrigin?: boolean;
  readonly setupScript?: "started" | "no-script" | "fails" | "dies";
  readonly setupAsync?: boolean;
  readonly setupOutput?: string;
  readonly setupStarted?: Effect.Effect<void>;
  readonly cancelSetup?: WorktreeSetupRunner.WorktreeSetupRunner["Service"]["cancel"];
  readonly setupCompletion?: Effect.Effect<WorktreeSetupRunner.WorktreeSetupCompletion>;
  readonly taskFolders?: Partial<TaskFolders.TaskFolders["Service"]>;
  readonly dispatchFails?: boolean;
  readonly dispatchDies?: boolean;
  readonly dispatchInterrupts?: boolean;
  readonly dispatchGate?: Effect.Effect<void>;
  readonly threadAttachedOnRecheck?: boolean;
  readonly threadArchivedOnRecheck?: boolean;
  readonly threadReadFailsOnRecheck?: boolean;
  readonly threadReadFailsAfterSetup?: boolean;
  readonly projectMissing?: boolean;
  readonly projectReadFails?: boolean;
  readonly existingBranchWorktreePath?: string | null;
  readonly createWorktreeFails?: boolean;
  readonly fetchWorktreeBaseFails?: boolean;
  readonly worktreeBaseMissing?: boolean;
  readonly removeWorktreeFails?: boolean;
  readonly deleteLocalBranchFails?: boolean;
  readonly createWorktreeGate?: Effect.Effect<void>;
  readonly existsFails?: boolean;
  readonly cleanupChild?: () => OrchestrationV2ThreadProjection;
  readonly cleanupRecord?: (
    command: Extract<OrchestrationV2ServerCommand, { type: "thread.worktree-cleanup.record" }>,
  ) => Effect.Effect<void, OrchestratorDispatchError>;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const thread = options.thread === undefined ? {} : options.thread;
  const scope = makeScope(options.capabilities ?? new Set(["preview", "worktree"]));
  let setupHasStarted = false;
  const receipts = new Set<CommandId>();
  const dispatch = vi.fn((command: OrchestrationV2ServerCommand) =>
    (options.dispatchGate ?? Effect.void).pipe(
      Effect.andThen(
        options.dispatchInterrupts
          ? (Effect.failCause(Cause.interrupt()) as never)
          : options.dispatchDies
            ? Effect.die(new Error("dispatch defect"))
            : options.dispatchFails
              ? (Effect.fail("simulated dispatch failure") as never)
              : Effect.succeed({ sequence: 1, storedEvents: [] }),
      ),
      Effect.tap(() =>
        command.type === "thread.worktree-cleanup.record"
          ? (options.cleanupRecord?.(command) ?? Effect.void).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  receipts.add(command.commandId);
                }),
              ),
            )
          : Effect.void,
      ),
    ),
  );
  const listLocalBranchNames = vi.fn((_: string) =>
    Effect.succeed(
      options.existingBranchWorktreePath === undefined
        ? ["dev"]
        : ["dev", "feature/taken", "feature/taken-idle"],
    ),
  );
  const getThreadRecords = vi.fn((id: ThreadId) => {
    const child = options.cleanupChild?.();
    if (child?.thread.id === id) return Effect.succeed(child);
    if (options.threadReadError === "dispatch") {
      return Effect.fail(
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:test:read"),
          commandType: "thread.metadata.update",
        }),
      ) as never;
    }
    if (
      (options.threadReadFailsOnRecheck === true && getThreadRecords.mock.calls.length > 1) ||
      (options.threadReadFailsAfterSetup === true && setupHasStarted)
    ) {
      return Effect.fail(
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:test:recheck"),
          commandType: "thread.metadata.update",
        }),
      ) as never;
    }
    if (
      options.threadAttachedOnRecheck === true &&
      getThreadRecords.mock.calls.length > 1 &&
      thread !== null
    ) {
      return Effect.succeed(
        makeProjection({ ...thread, worktreePath: "/worktrees/project/raced" }),
      );
    }
    if (
      options.threadArchivedOnRecheck === true &&
      getThreadRecords.mock.calls.length > 1 &&
      thread !== null
    ) {
      return Effect.succeed(makeProjection({ ...thread, archivedAt: "2026-01-02T00:00:00.000Z" }));
    }
    return id === threadId && thread !== null
      ? Effect.succeed(makeProjection(thread))
      : Effect.fail(new OrchestratorProjectionError({ threadId: id }));
  });
  const getById = vi.fn((id: ProjectId) =>
    options.projectReadFails
      ? (Effect.fail("simulated project read failure") as never)
      : Effect.succeed(
          id === projectId && options.projectMissing !== true
            ? Option.some({ ...project, workspaceRoot: options.workspaceRoot ?? workspaceRoot })
            : Option.none(),
        ),
  );
  const removeWorktree = vi.fn((_: unknown) =>
    options.removeWorktreeFails
      ? (Effect.fail("simulated worktree removal failure") as never)
      : Effect.void,
  );
  const deleteLocalBranch = vi.fn((_: unknown) =>
    options.deleteLocalBranchFails
      ? (Effect.fail("simulated local branch deletion failure") as never)
      : Effect.void,
  );
  const fetchWorktreeBaseCommit = vi.fn((_: unknown) =>
    options.fetchWorktreeBaseFails
      ? (Effect.fail("simulated fetch failure") as never)
      : options.worktreeBaseMissing
        ? Effect.succeed(null)
        : Effect.succeed({ commitSha: "abc123", remoteRefName: "origin/dev" }),
  );
  const createWorktree = vi.fn(
    (input: { readonly newRefName?: string | undefined; readonly path: string | null }) =>
      options.createWorktreeFails
        ? (Effect.fail("simulated worktree creation failure") as never)
        : (options.createWorktreeGate ?? Effect.void).pipe(
            Effect.andThen(
              Effect.succeed({
                worktree: {
                  path: input.path ?? `/worktrees/project/${input.newRefName}`,
                  refName: input.newRefName ?? "detached",
                },
              }),
            ),
          ),
  );
  const listRefs = vi.fn((input: { readonly cwd: string; readonly query?: string | undefined }) =>
    Effect.succeed({
      refs:
        options.existingBranchWorktreePath === undefined
          ? []
          : [
              {
                name: input.query ?? "",
                current: false,
                isDefault: false,
                worktreePath: options.existingBranchWorktreePath,
              },
            ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: options.existingBranchWorktreePath === undefined ? 0 : 1,
    }),
  );
  const localStatus = vi.fn((_: unknown) =>
    Effect.succeed({
      isRepo: options.notARepo !== true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: options.currentBranch === undefined ? "dev" : options.currentBranch,
      hasWorkingTreeChanges: options.dirty === true,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    }),
  );
  const refreshStatus = vi.fn((_: string) => Effect.die("refreshStatus stub"));
  const cancelSetup = vi.fn(options.cancelSetup ?? (() => Effect.void));
  const runForThread = vi.fn(
    (input: Parameters<WorktreeSetupRunner.WorktreeSetupRunner["Service"]["runForThread"]>[0]) => {
      switch (options.setupScript ?? "started") {
        case "no-script":
          return Effect.succeed({ status: "no-script" } as const);
        case "dies":
          return Effect.die(new Error("setup runner defect"));
        case "fails":
          return Effect.fail(
            new WorktreeSetupRunner.WorktreeSetupProjectNotFoundError({
              threadId,
              worktreePath: input.worktreePath,
            }),
          );
        default:
          return (options.setupStarted ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                setupHasStarted = true;
              }),
            ),
            Effect.as({
              status: "started",
              async: options.setupAsync ?? false,
              scriptId: "setup",
              scriptName: "Setup",
              scriptCommand: "vp install",
              terminalId: "setup-terminal",
              cwd: input.worktreePath,
              completion: (options.setupOutput === undefined
                ? Effect.void
                : (input.observeCompletion?.onOutputLine?.(options.setupOutput) ?? Effect.void)
              ).pipe(
                Effect.andThen(
                  options.setupCompletion ?? Effect.succeed({ exitCode: 0, durationMs: 0 }),
                ),
              ),
            } as const),
          );
      }
    },
  );

  const layer = WorktreeMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch,
          hasReceipt: (id) => Effect.sync(() => receipts.has(id)),
          hasAcceptedReceipt: (id) => Effect.sync(() => receipts.has(id)),
          getThreadRecords,
          getThreadShell: () =>
            Effect.succeed(thread === null ? null : (makeProjection(thread).thread as never)),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        Layer.mock(ProjectService.ProjectService)({
          getById,
        } satisfies Partial<ProjectService.ProjectService["Service"]>),
        ServerSettings.layerTest({
          newWorktreesStartFromOrigin: options.newWorktreesStartFromOrigin ?? false,
          ...(options.projectNewWorktreesStartFromOrigin === undefined
            ? {}
            : {
                projectSettingsOverrides: {
                  [projectId]: {
                    newWorktreesStartFromOrigin: options.projectNewWorktreesStartFromOrigin,
                  },
                },
              }),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          resolveCommit: () => Effect.succeed({ commitSha: "initial" }),
          execute: () => Effect.succeed({ stdout: "", stdoutTruncated: false } as never),
          invalidateRefs: () => Effect.void,
          ...options.checkoutGit,
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          listRefs,
          listLocalBranchNames,
          localStatus,
          fetchWorktreeBaseCommit,
          createWorktree,
          removeWorktree,
          deleteLocalBranch,
          ...options.git,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
        Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
          runForThread,
          cancel: cancelSetup,
          isActive: () => Effect.succeed(options.cleanupChild === undefined),
        } satisfies Partial<WorktreeSetupRunner.WorktreeSetupRunner["Service"]>),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
          ...options.taskFolders,
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshStatus,
        } satisfies Partial<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]>),
        NodeServices.layer,
        NodeCrypto.layer,
        SqlitePersistence.layerMemory.pipe(Layer.orDie),
        options.existsFails
          ? FileSystem.layerNoop({
              exists: (path) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "exists",
                    pathOrDescriptor: path,
                  }),
                ),
            })
          : Layer.empty,
      ),
    ),
  );

  return {
    layer,
    scope,
    listRefs,
    dispatch,
    fetchWorktreeBaseCommit,
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    localStatus,
    runForThread,
    cancelSetup,
  };
};

const expectTypedFailure = (exit: Exit.Exit<unknown, unknown>, expected: object): void => {
  if (!Exit.isFailure(exit)) {
    expect.fail(`Expected a failure exit, got: ${JSON.stringify(exit)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail") {
    expect.fail(`Expected a typed Fail cause, got: ${reason?._tag ?? "no reason"}`);
  }
  expect(reason.error).toMatchObject(expected);
};

// Resolve once so calls share the in-flight guard.
const resolveService = (harness: ReturnType<typeof makeHarness>) =>
  WorktreeMcpService.WorktreeMcpService.pipe(Effect.provide(harness.layer));

const runHandoff = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.handoff(harness.scope, input);
  }).pipe(Effect.provide(harness.layer));

const runStatus = (harness: ReturnType<typeof makeHarness>) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.status(harness.scope);
  }).pipe(Effect.provide(harness.layer));

const decodeHandoffInput = Schema.decodeUnknownEffect(WorktreeMcpHandoffInput);

describe("t3_worktree_handoff", () => {
  it.effect("requires explicit permission to leave uncommitted root changes behind", () =>
    Effect.gen(function* () {
      const dirty = makeHarness({ dirty: true });
      const input = { branch: "feature/dirty-root", runSetupScript: false };
      expectTypedFailure(yield* Effect.exit(runHandoff(dirty, input)), {
        code: "invalid_request",
        message: expect.stringContaining("allowDirtyRoot"),
      });
      expect(dirty.createWorktree).not.toHaveBeenCalled();
      expect((yield* runHandoff(dirty, { ...input, allowDirtyRoot: true })).branch).toBe(
        input.branch,
      );
    }),
  );
  it.effect("rereads local status after a clean result was cached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const manager = yield* GitManager.GitManager;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const git = (...args: ReadonlyArray<string>) =>
        driver.execute({ operation: "worktree-test", cwd, args });
      yield* git("init", "-q");
      const file = path.join(cwd, "tracked");
      yield* fs.writeFileString(file, "clean\n");
      yield* git("add", "tracked");
      yield* git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-qm",
        "initial",
      );
      const status = manager.localStatus({ cwd }, { includeBranchChanges: false });
      expect((yield* status).hasWorkingTreeChanges).toBe(false);
      yield* fs.writeFileString(file, "changed\n");
      expect((yield* status).hasWorkingTreeChanges).toBe(false);
      const harness = makeHarness({
        workspaceRoot: cwd,
        git: { localStatus: manager.localStatus },
      });
      expectTypedFailure(
        yield* Effect.exit(
          runHandoff(harness, { branch: "feature/dirty-cache", runSetupScript: false }),
        ),
        { code: "invalid_request", message: expect.stringContaining("allowDirtyRoot") },
      );
      expect(harness.createWorktree).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        GitManager.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProjectStoreV2)({}),
              Layer.mock(ProjectionStoreV2)({}),
              Layer.mock(ProviderRegistry)({}),
              Layer.mock(PullRequestService)({}),
              Layer.mock(SourceControlProviderRegistry)({ resolveLink: () => undefined }),
              Layer.mock(TextGeneration)({}),
              Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({}),
              ServerSettings.layerTest(),
            ),
          ),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "worktree-dirty-test-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  // regression: #22971 a separate send let the detach settle the run before its follow-up existed
  it.effect("commits the continuation with the thread binding", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/continue",
        continuationPrompt: "Keep going.",
      });
      expect(result.continuation).toEqual({ status: "scheduled", delivery: "queued" });
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.metadata.update",
          worktreePath: "/worktrees/project/feature/continue",
          continuation: expect.objectContaining({ text: "Keep going." }),
        }),
      );
    });
  });

  it.effect("uses the fetched commit and remote PR base for an explicit local alias", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "handoff-remote-base-" });
      const cwd = `${directory}/repo`;
      const remote = `${directory}/remote.git`;
      const worktreePath = `${directory}/worktree`;
      yield* fs.makeDirectory(cwd);
      const command = (at: string, args: string[]) =>
        git.execute({ operation: "handoff-test", cwd: at, args });
      yield* command(cwd, ["init", "-b", "stable"]);
      yield* command(cwd, ["config", "user.name", "Test"]);
      yield* command(cwd, ["config", "user.email", "test@example.test"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "remote base"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "upstream", remote]);
      yield* command(cwd, ["push", "-u", "upstream", "stable:release"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "local only"]);
      const harness = makeHarness({
        git: {
          fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
          createWorktree: (input) => git.createWorktree({ ...input, cwd, path: worktreePath }),
        },
      });
      const result = yield* runHandoff(harness, {
        branch: "feature/from-remote",
        baseRef: "stable",
        startFromOrigin: true,
        runSetupScript: false,
      });

      expect(result.worktreePath).toBe(worktreePath);
      expect(result.startedFromOrigin).toBe(true);
      expect(result.setupScript).toEqual({ status: "skipped" });
      expect((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(remoteHead);
      const preview = yield* git.getReviewDiffPreview({ cwd: worktreePath });
      const comparisonBase = preview.sources.find(
        (source) => source.kind === "branch-range",
      )!.baseRef;
      expect(
        (yield* command(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`])).stdout.trim(),
      ).toBe(remoteHead);
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "handoff-remote-git-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("fails when the thread is already attached to a worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/existing", worktreePath: "/worktrees/project/existing" },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/second" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "already_in_worktree",
      });
      expect(harness.createWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("rejects an existing branch with an actionable error naming its checkout", () => {
    const harness = makeHarness({ existingBranchWorktreePath: "/elsewhere/checkout" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/taken" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      const error = (reason as { readonly error: { code: string; message: string } }).error;
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("feature/taken");
      expect(error.message).toContain("already exists");
      expect(error.message).toContain("/elsewhere/checkout");
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.fetchWorktreeBaseCommit).not.toHaveBeenCalled();
    });
  });

  it.effect("does not trip the pre-flight on similarly named branches", () => {
    const harness = makeHarness({ existingBranchWorktreePath: null });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/take" });
      expect(result.branch).toBe("feature/take");
      expect(harness.createWorktree).toHaveBeenCalledTimes(1);
    });
  });

  it.effect("propagates an interrupted dispatch without rolling back the worktree", () => {
    const harness = makeHarness({ dispatchInterrupts: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-int" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(harness.cancelSetup).toHaveBeenCalledExactlyOnceWith(threadId);
      expect(harness.removeWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("falls back to the local base when no remote holds it", () => {
    const harness = makeHarness({ worktreeBaseMissing: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/local-fallback",
        baseRef: "dev",
        startFromOrigin: true,
      });
      expect(harness.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ refName: "dev", baseRefName: "dev" }),
      );
      expect(result.startedFromOrigin).toBe(false);
    });
  });

  it.effect("defaults startFromOrigin to the project's override", () => {
    const harness = makeHarness({ projectNewWorktreesStartFromOrigin: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/project-origin" });
      expect(harness.fetchWorktreeBaseCommit).toHaveBeenCalled();
      expect(result.startedFromOrigin).toBe(true);
    });
  });

  it.effect("removes the created worktree when the thread update dies with a defect", () => {
    const harness = makeHarness({ dispatchDies: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-defect" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/dispatch-defect",
        force: false,
      });
    });
  });

  it.effect("limits failed handoff rollback to branches created by the task folder", () => {
    const adopted = "/repo/adopted";
    const created = "/repo/created";
    const root = "/worktrees/task-folder";
    const branch = "feature/mixed";
    const plan = {
      projectId,
      projectRoot: workspaceRoot,
      projectIsRepository: true,
      anchor: "/repo",
      repositories: [],
      trackedRepositories: [adopted, created],
    } satisfies TaskFolders.TaskFolderPlan;
    const remove = vi.fn(() => Effect.succeed({ removed: [], kept: [] }));
    const harness = makeHarness({
      dispatchFails: true,
      taskFolders: {
        plan: () => Effect.succeed(plan),
        create: () =>
          Effect.succeed({
            taskFolder: {
              root,
              projectId,
              projectRoot: workspaceRoot,
              projectPath: `${root}/project`,
              projectIsWorktree: true,
              anchor: plan.anchor,
              repositories: [adopted, created].map((repositoryPath) => ({
                repositoryPath,
                worktreePath: `${root}/${repositoryPath.split("/").at(-1)}`,
                name: repositoryPath,
              })),
            },
            branch,
            createdBranchIn: new Map([[created, "abc123"]]),
            laidOutByProject: false,
            repositoriesStartedFromOrigin: false,
          }),
        remove,
      },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch, runSetupScript: false }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(remove).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          root,
          deleteBranch: branch,
          deleteBranchIn: new Map([[created, "abc123"]]),
        }),
      );
    });
  });

  it.effect("re-checks attachment after creating the worktree and backs out on a race", () => {
    const harness = makeHarness({ threadAttachedOnRecheck: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/raced" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "already_in_worktree" });
      expect(harness.createWorktree).toHaveBeenCalledTimes(1);
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/raced",
        force: true,
      });
      expect(harness.deleteLocalBranch).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        refName: "feature/raced",
        force: true,
      });
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });

  it.effect("removes the created worktree when the recheck read fails", () => {
    const harness = makeHarness({ threadReadFailsOnRecheck: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/recheck-fails" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/recheck-fails",
        force: true,
      });
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });

  it.effect("backs out when the thread is archived during worktree creation", () => {
    const harness = makeHarness({ threadArchivedOnRecheck: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/archived-race" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "invalid_request" });
      expect(harness.dispatch).not.toHaveBeenCalled();
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/archived-race",
        force: true,
      });
    });
  });

  it.effect.each([0, 17])(
    "awaits blocking setup before dispatch when it exits with %i",
    (exitCode) =>
      Effect.gen(function* () {
        const waiting = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const harness = makeHarness({
          setupCompletion: Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ exitCode, durationMs: 0 }),
          ),
        });
        const fiber = yield* runHandoff(harness, {
          branch: "feature/blocking-setup",
          continuationPrompt: "Keep going.",
        }).pipe(Effect.forkChild);
        expect(
          yield* Effect.raceFirst(
            Deferred.await(waiting).pipe(Effect.as("awaiting setup")),
            Fiber.await(fiber).pipe(Effect.as("handoff ended early")),
          ),
        ).toBe("awaiting setup");
        expect(harness.dispatch).not.toHaveBeenCalled();
        yield* Deferred.succeed(finish, undefined);
        const result = yield* Fiber.await(fiber);
        if (exitCode === 0) {
          expect(harness.dispatch.mock.calls[0]?.[0]).toMatchObject({
            continuation: { text: "Keep going." },
          });
          expect(result).toMatchObject({
            _tag: "Success",
            value: { continuation: { status: "scheduled" } },
          });
        } else {
          expect(harness.dispatch).not.toHaveBeenCalled();
          expectTypedFailure(result, {
            code: "operation_failed",
            message: "The blocking setup script exited with code 17.",
          });
        }
      }),
  );

  it.effect.each(["attachment recheck", "bind"] as const)(
    "stops async setup before removing the worktree after a failed %s",
    (phase) =>
      Effect.gen(function* () {
        const steps: string[] = [];
        const record = (step: string) =>
          Effect.sync(() => {
            steps.push(step);
          });
        const harness = makeHarness({
          ...(phase === "bind" ? { dispatchFails: true } : { threadReadFailsAfterSetup: true }),
          setupAsync: true,
          setupStarted: record("started"),
          cancelSetup: () => record("cancelled"),
          git: { removeWorktree: () => record("removed") },
        });
        const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/async-rollback" }));
        expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
        expect(steps).toEqual(["started", "cancelled", "removed"]);
      }),
  );

  it.effect("cancels blocking setup on interruption and rolls back before binding", () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const harness = makeHarness({
        setupCompletion: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const fiber = yield* runHandoff(harness, { branch: "feature/cancel-setup" }).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(fiber);
      expect(harness.cancelSetup).toHaveBeenCalledExactlyOnceWith(threadId);
      expect(harness.removeWorktree).toHaveBeenCalledTimes(1);
      expect(harness.dispatch).not.toHaveBeenCalled();
    }),
  );

  it.effect.each(["attachment recheck", "bind"] as const)(
    "reports the retained checkout when completed setup prevents rollback after a failed %s",
    (phase) =>
      Effect.gen(function* () {
        const harness = makeHarness({
          ...(phase === "bind" ? { dispatchFails: true } : { threadReadFailsAfterSetup: true }),
          checkoutGit: {
            execute: () =>
              Effect.succeed({ stdout: "?? setup-output", stdoutTruncated: false } as never),
          },
        });
        const branch = "feature/retain-setup";
        const result = yield* runHandoff(harness, { branch }).pipe(Effect.flip);
        expect(result.code).toBe("operation_failed");
        expect(result.message).toContain(
          `Rollback incomplete for worktreePath '/worktrees/project/${branch}' and branch '${branch}': The checkout has working tree changes.`,
        );
        expect(harness.cancelSetup).toHaveBeenCalledExactlyOnceWith(threadId);
        expect(harness.removeWorktree).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "reports incomplete rollback when setup is skipped and removal fails after bind failure",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          dispatchFails: true,
          removeWorktreeFails: true,
        });
        const branch = "feature/skipped-setup-remove-fail";
        const result = yield* runHandoff(harness, { branch, runSetupScript: false }).pipe(
          Effect.flip,
        );
        expect(result.code).toBe("operation_failed");
        expect(result.message).toContain(
          `Rollback incomplete for worktreePath '/worktrees/project/${branch}' and branch '${branch}':`,
        );
      }),
  );

  it.effect("cancels timed-out blocking setup and rolls back before binding", () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const harness = makeHarness({
        setupCompletion: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const fiber = yield* runHandoff(harness, {
        branch: "feature/timeout-setup",
        continuationPrompt: "Keep going.",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("10 minutes");
      const result = yield* Fiber.await(fiber);
      expect(harness.cancelSetup).toHaveBeenCalledExactlyOnceWith(threadId);
      expectTypedFailure(result, {
        code: "operation_failed",
        message: expect.stringContaining("timed out"),
      });
      expect(harness.removeWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ force: false }),
      );
      expect(harness.dispatch).not.toHaveBeenCalled();
    }),
  );

  it.effect.each(["moved tip", "removal failed"] as const)(
    "keeps the session and reports the checkout after %s",
    (problem) =>
      Effect.gen(function* () {
        let reads = 0;
        const harness = makeHarness({
          setupOutput: `${"🎉".repeat(1200)} ghp_fixtureToken eyJhbGciOiJub25lIn0.eyAic3ViIjogIjEiIH0.signatureVal password=private-value setup failed`,
          setupCompletion: Effect.succeed({ exitCode: 1, durationMs: 0 }),
          checkoutGit: {
            resolveCommit: () =>
              Effect.sync(() => ({
                commitSha: ++reads > 1 && problem === "moved tip" ? "new-commit" : "initial",
              })),
          },
          ...(problem === "removal failed"
            ? { git: { removeWorktree: () => Effect.die("worktree removal failed") } }
            : {}),
        });
        const branch = "feature/preserve";
        const result = yield* runHandoff(harness, { branch }).pipe(Effect.flip);
        expect(result.code).toBe("operation_failed");
        expect(result.message).toContain(
          `worktreePath '/worktrees/project/${branch}' and branch '${branch}'`,
        );
        expect(result.message).toContain("[REDACTED] [REDACTED] password=[REDACTED] setup failed");
        expect(result.message).not.toMatch(/private-value|ghp_fixtureToken|eyJhbGci|signatureVal/);
        expect(
          new TextEncoder().encode(result.message.split("Setup output tail:\n")[1]).length,
        ).toBeLessThanOrEqual(4096);
        expect(harness.dispatch).not.toHaveBeenCalled();
        if (problem === "moved tip") expect(harness.removeWorktree).not.toHaveBeenCalled();
      }),
  );

  it.effect("runs the setup script even when interrupted during the binding dispatch", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const dispatchEntered = yield* Deferred.make<void>();
      const harness = makeHarness({
        dispatchGate: Deferred.succeed(dispatchEntered, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
        ),
      });

      const fiber = yield* Effect.forkChild(
        runHandoff(harness, {
          branch: "feature/interrupted",
          continuationPrompt: "Keep going in the worktree.",
        }),
      );
      yield* Deferred.await(dispatchEntered);
      const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber), {
        startImmediately: true,
      });
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.await(fiber);
      yield* Fiber.join(interruption);

      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.runForThread).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("creates the worktree in the managed directory even when a call names a path", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const input = yield* decodeHandoffInput({
        branch: "feature/elsewhere",
        path: "/home/user/.ssh/checkout",
      });
      const result = yield* runHandoff(harness, input);
      expect(harness.createWorktree).toHaveBeenCalledWith(expect.objectContaining({ path: null }));
      expect(result.worktreePath).toBe("/worktrees/project/feature/elsewhere");
    });
  });

  it.effect("releases the per-thread guard after a failed handoff", () => {
    const harness = makeHarness({
      thread: { worktreePath: "/worktrees/project/existing" },
    });
    return Effect.gen(function* () {
      const service = yield* resolveService(harness);

      const first = yield* Effect.exit(
        service.handoff(harness.scope, { branch: "feature/guard-1" }),
      );
      expectTypedFailure(first, { _tag: "WorktreeMcpFailure", code: "already_in_worktree" });
      const second = yield* Effect.exit(
        service.handoff(harness.scope, { branch: "feature/guard-2" }),
      );
      expectTypedFailure(second, { _tag: "WorktreeMcpFailure", code: "already_in_worktree" });
    });
  });

  it.effect("serializes concurrent handoffs for the same thread", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const harness = makeHarness({ createWorktreeGate: Deferred.await(gate) });

      const service = yield* resolveService(harness);

      const first = yield* Effect.forkChild(
        Effect.exit(service.handoff(harness.scope, { branch: "feature/race-1" })),
      );
      yield* Effect.yieldNow;

      const second = yield* Effect.exit(
        service.handoff(harness.scope, { branch: "feature/race-2" }),
      );
      expectTypedFailure(second, { _tag: "WorktreeMcpFailure", code: "handoff_in_progress" });

      yield* Deferred.succeed(gate, undefined);
      const firstExit = yield* Fiber.join(first);
      expect(Exit.isSuccess(firstExit)).toBe(true);
      expect(harness.createWorktree).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("rolls back when the setup runner defects", () => {
    const harness = makeHarness({ setupScript: "dies" });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/setup-dies" }).pipe(Effect.exit);
      expectTypedFailure(result, { code: "operation_failed", message: "setup runner defect" });
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });
});

describe("t3_worktree_status", () => {
  it.effect("reports an attached thread's worktree and branch", () => {
    const harness = makeHarness({
      thread: {
        worktreePath: "/worktrees/project/existing",
        branch: "feature/existing",
      },
      projectNewWorktreesStartFromOrigin: true,
    });
    return Effect.gen(function* () {
      const result = yield* runStatus(harness);
      expect(result).toMatchObject({
        attached: true,
        worktreePath: "/worktrees/project/existing",
        branch: "feature/existing",
        defaultStartFromOrigin: true,
        threadId,
        projectId,
        defaultBranch: "main",
        taskFolder: null,
        repositoryIdentity: null,
        verifyGates: { approved: [], proposed: [] },
        setupActive: true,
        scripts: [],
        pullRequests: [],
        issues: [],
      });
    });
  });
});

describe("t3_worktree_list", () => {
  const listRefs = (harness: ReturnType<typeof makeHarness>, worktreePath: string | null) =>
    Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.listRefs({ worktreePath, workspaceRoot });
    }).pipe(Effect.provide(harness.layer));

  it.effect("lists refs from the thread's worktree, or the project root once it was removed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const worktreePath = yield* fs.makeTempDirectoryScoped({ prefix: "worktree-list-" });
      const harness = makeHarness();
      yield* listRefs(harness, worktreePath);
      yield* listRefs(harness, `${worktreePath}/removed`);
      expect(harness.listRefs.mock.calls.map(([input]) => input.cwd)).toEqual([
        worktreePath,
        workspaceRoot,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails instead of falling back when the worktree cannot be checked", () => {
    const harness = makeHarness({ existsFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(listRefs(harness, "/worktrees/project/unreadable"));
      expectTypedFailure(exit, { _tag: "PlatformError" });
      expect(harness.listRefs).not.toHaveBeenCalled();
    });
  });
});

it.effect("rejects cleanup across caller and child ownership boundaries", () => {
  const harness = makeHarness({ thread: { worktreePath: "/managed/worktree", branch: "feature" } });
  return Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    const input = { threadId };
    const scope = makeScope(new Set(["worktree"]));
    const external = yield* service
      .cleanup({ ...scope, thread: undefined }, input)
      .pipe(Effect.flip);
    expect(external.code).toBe("thread_credential_required");
    const child = yield* service
      .cleanup({ ...scope, thread: { ...scope.thread!, subagent: true } }, input)
      .pipe(Effect.flip);
    expect(child.code).toBe("capability_denied");
    const self = yield* service.cleanup(scope, input).pipe(Effect.flip);
    expect(self.code).toBe("invalid_request");
  }).pipe(Effect.provide(harness.layer));
});

it.live.each(["fresh", "same", "new"] as const)(
  "replays terminal cleanup receipts for a real Git worktree (%s request)",
  (retry) => {
    const state: TaskFoldersTestState = {
      workspaceRoot: "/unset",
      trackedFolders: [],
      thread: null,
    };
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const folders = yield* TaskFolders.TaskFolders;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cleanup-receipt-" });
      const run = (...args: ReadonlyArray<string>) => git.execute({ cwd, operation: "test", args });
      yield* run("init", "-b", "main");
      yield* run(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      );
      state.workspaceRoot = cwd;
      const plan = (yield* folders.plan({
        projectId: taskFoldersTestProjectId,
        forceTaskFolder: true,
      }))!;
      const {
        taskFolder: { projectPath: worktreePath },
      } = yield* folders.create({
        plan,
        branch: "merged",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const childId = ThreadId.make("receipt-child");
      state.thread = { worktreePath, branch: "merged" };
      let interruptProgress = retry !== "fresh";
      const harness = makeHarness({
        cleanupChild: () => ({
          ...makeProjection(state.thread!),
          thread: {
            ...makeProjection(state.thread!).thread,
            id: childId,
            projectId: taskFoldersTestProjectId,
            lineage: {
              parentThreadId: threadId,
              rootThreadId: threadId,
              relationshipToParent: "subagent",
            },
            forkedFrom: { type: "node", nodeId: NodeId.make("node:child") },
          },
        }),
        cleanupRecord: (command) =>
          Effect.suspend(() => {
            const worktreeCleanupState = command.state;
            if (
              interruptProgress &&
              worktreeCleanupState.checkouts.some(({ status }) => status === "removed")
            ) {
              interruptProgress = false;
              return Effect.fail(
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Progress receipt unavailable.",
                }),
              );
            }
            state.thread = { ...state.thread!, worktreeCleanupState };
            return Effect.void;
          }),
        taskFolders: folders,
      });
      yield* Effect.gen(function* () {
        const service = yield* WorktreeMcpService.WorktreeMcpService;
        const dirty = path.join(worktreePath, "dirty.txt");
        yield* fs.writeFileString(dirty, "untracked");
        const cleanup = (clientRequestId: string, deleteBranch = false) =>
          service.cleanup(harness.scope, { threadId: childId, clientRequestId, deleteBranch });
        const kept = yield* cleanup("req-1");
        expect(kept.checkouts[0]).toMatchObject({
          status: "kept",
          reason: expect.stringContaining("untracked"),
        });
        yield* fs.remove(dirty);
        expect(yield* cleanup("req-1")).toEqual(kept);
        expect((yield* cleanup("req-1", true).pipe(Effect.flip)).code).toBe("invalid_request");
        expect(
          (yield* service
            .cleanup(harness.scope, { threadId, clientRequestId: "req-1" })
            .pipe(Effect.flip)).code,
        ).toBe("invalid_request");
        expect(yield* fs.exists(worktreePath)).toBe(true);

        const removed = yield* cleanup("req-2");
        expect(removed.checkouts[0]).toEqual({ path: worktreePath, status: "removed" });
        expect(yield* fs.exists(worktreePath)).toBe(false);
        if (retry === "fresh") {
          expect(yield* cleanup("req-2")).toEqual(removed);
        } else {
          expect(removed.reconciliationPending).toBe(true);
          const next = retry === "same" ? "req-2" : "req-3";
          const finished = yield* cleanup(next);
          expect(finished.checkouts[0]?.status).toBe("already_removed");
          expect(finished.reconciliationPending).toBeUndefined();
          expect(yield* cleanup(next)).toEqual(finished);
        }
        expect((yield* cleanup("req-4")).checkouts[0]?.status).toBe("already_removed");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        layerTaskFoldersWithGit(state).pipe(
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-cleanup-receipt-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  },
);

it.live(
  "fails instead of acknowledging a pre-mutation kept refusal if its receipt update fails",
  () => {
    const state: TaskFoldersTestState = {
      workspaceRoot: "/unset",
      trackedFolders: [],
      thread: null,
    };
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const folders = yield* TaskFolders.TaskFolders;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cleanup-receipt-fail-" });
      const run = (...args: ReadonlyArray<string>) => git.execute({ cwd, operation: "test", args });
      yield* run("init", "-b", "main");
      yield* run(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      );
      state.workspaceRoot = cwd;
      const plan = (yield* folders.plan({
        projectId: taskFoldersTestProjectId,
        forceTaskFolder: true,
      }))!;
      const {
        taskFolder: { projectPath: worktreePath },
      } = yield* folders.create({
        plan,
        branch: "merged",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const childId = ThreadId.make("receipt-fail-child");
      state.thread = { worktreePath, branch: "merged" };
      const sqlLayer = SqlitePersistence.layerMemory.pipe(Layer.orDie);
      const childProjection = () => ({
        ...makeProjection(state.thread!),
        thread: {
          ...makeProjection(state.thread!).thread,
          id: childId,
          projectId: taskFoldersTestProjectId,
          lineage: {
            parentThreadId: threadId,
            rootThreadId: threadId,
            relationshipToParent: "subagent" as const,
          },
          forkedFrom: { type: "node" as const, nodeId: NodeId.make("node:child") },
        },
      });
      const scope = makeScope(new Set(["preview", "worktree"]));
      const layer = WorktreeMcpService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
              hasReceipt: () => Effect.succeed(false),
              hasAcceptedReceipt: () => Effect.succeed(false),
              getThreadRecords: () => Effect.succeed(childProjection()),
              getThreadShell: () => Effect.succeed(makeProjection({}).thread as never),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            ServerSettings.layerTest(),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(GitWorkflowService.GitWorkflowService)({}),
            Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
              isActive: () => Effect.succeed(false),
            }),
            Layer.succeed(TaskFolders.TaskFolders, folders),
            Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
            NodeServices.layer,
            NodeCrypto.layer,
            sqlLayer,
          ),
        ),
        Layer.provideMerge(sqlLayer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* WorktreeMcpService.WorktreeMcpService;
        yield* fs.writeFileString(path.join(worktreePath, "dirty.txt"), "untracked");
        yield* sql`
        CREATE TRIGGER block_cleanup_receipt_update
        BEFORE UPDATE ON worktree_cleanup_requests
        BEGIN
          SELECT RAISE(ABORT, 'simulated receipt update failure');
        END
      `;
        const error = yield* service
          .cleanup(scope, { threadId: childId, clientRequestId: "req-fail" })
          .pipe(Effect.flip);
        expect(error.code).toBe("operation_failed");
        expect(error.message).toContain("Unable to save cleanup receipt");
        expect(yield* fs.exists(worktreePath)).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        layerTaskFoldersWithGit(state).pipe(
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-cleanup-receipt-fail-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  },
);
