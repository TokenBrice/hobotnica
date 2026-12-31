import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  NodeId,
  type OrchestrationV2ServerCommand,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  WorktreeMcpHandoffInput,
  WorktreeMcpStatusResult,
} from "@hobotnica/contracts";
import { copyTemplateGitRepo } from "@hobotnica/provider-testing/templateGitRepo";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitManager from "../git/GitManager.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/codexIdentity.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { SourceControlProviderRegistry } from "../sourceControl/SourceControlProviderRegistry.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { mockGit, type MockedGit } from "../testUtils/mockGit.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/orchestrator/errors.ts";
import {
  driver,
  layerProjectServiceTest,
  makeLayerTest,
  modelSelection,
} from "../orchestration-v2/runtimeLayer.testHelpers.testkit.ts";
import {
  events,
  runFixture,
  subagentFixture,
  threadFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { ThreadCommandExecutor } from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadWatchReactor from "../orchestration-v2/ThreadWatchReactor.ts";
import * as ThreadWatchStore from "../orchestration-v2/ThreadWatchStore.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import type { Caller } from "./threadAccess.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

const encodeStatus = Schema.encodeEffect(WorktreeMcpStatusResult);
const environmentId = EnvironmentId.make("environment-worktree-test");
const threadId = ThreadId.make("thread:worktree-test");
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

const makeChildProjection = (
  childId: ThreadId,
  overrides: ThreadFixture = {},
): OrchestrationV2ThreadProjection => ({
  ...makeProjection(overrides),
  thread: {
    ...makeProjection(overrides).thread,
    id: childId,
    projectId,
    lineage: {
      parentThreadId: threadId,
      rootThreadId: threadId,
      relationshipToParent: "subagent",
    },
    forkedFrom: { type: "node", nodeId: NodeId.make(`node:child:${childId}`) },
  },
});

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
  readonly git?: Partial<MockedGit>;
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
  readonly setupActive?: boolean;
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
  readonly cleanupChild?: (id: ThreadId) => OrchestrationV2ThreadProjection;
  readonly cleanupRecord?: (
    command: Extract<OrchestrationV2ServerCommand, { type: "thread.worktree-cleanup.record" }>,
  ) => Effect.Effect<void, OrchestratorDispatchError>;
  readonly subagents?: ReadonlyArray<{
    readonly id: NodeId;
    readonly childThreadId: ThreadId | null;
    readonly title?: string | null;
    readonly seatIndex?: number;
  }>;
  readonly wave?: {
    readonly waveId: string;
    readonly members: ReadonlyArray<{
      readonly seat_index: number;
      readonly task_id: NodeId | null;
      readonly thread_id: ThreadId | null;
      readonly label: string | null;
      readonly status: string;
    }>;
  };
  readonly waves?: ReadonlyArray<NonNullable<HarnessOptions["wave"]>>;
  readonly waveKey?: string;
  readonly waveReadFails?: boolean;
  readonly tasksReadFails?: boolean;
}

/** Stands in for the `writesEnvironment` check the cleanup handler passes into the service. */
const makeCheck = (
  scope: McpInvocationContext.McpInvocationScope,
  refused: () => boolean = () => false,
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const caller = yield* threads.getThreadShell(threadId).pipe(Effect.orDie);
    if (refused() || caller === null || caller.runtimeMode !== "full-access")
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "This action requires a local Full access / Default thread.",
      });
    return {
      scope,
      threads,
      caller,
      limits: { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode },
    } satisfies Caller;
  });

const makeHarness = (options: HarnessOptions = {}) => {
  const thread = options.thread === undefined ? {} : options.thread;
  const scope = makeScope(options.capabilities ?? new Set(["preview", "worktree"]));
  let setupHasStarted = false;
  let callerDowngraded = false;
  let checkRefused = false;
  const receipts = new Set<CommandId>();
  const lookupIds: ThreadId[] = [];
  const lookupFilters: Array<ReadonlyArray<string> | undefined> = [];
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
  const getThreadRecords = vi.fn(
    (
      id: ThreadId,
      fields: ReadonlyArray<string> = [],
      filter?: { readonly subagentIds?: ReadonlyArray<string> },
    ) => {
      if (fields.includes("subagents")) {
        lookupIds.push(id);
        lookupFilters.push(filter?.subagentIds);
        if (options.tasksReadFails === true)
          return Effect.fail(new OrchestratorProjectionError({ threadId: id })) as never;
        const requested = filter?.subagentIds;
        return Effect.succeed({
          thread: makeProjection(thread === null ? {} : thread).thread,
          subagents: (options.subagents ?? []).filter(
            (task) => requested === undefined || requested.includes(task.id),
          ),
        } as never);
      }
      const child = options.cleanupChild?.(id);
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
        return Effect.succeed(
          makeProjection({ ...thread, archivedAt: "2026-01-02T00:00:00.000Z" }),
        );
      }
      return id === threadId && thread !== null
        ? Effect.succeed(makeProjection(thread))
        : Effect.fail(new OrchestratorProjectionError({ threadId: id }));
    },
  );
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

  const sqlLayer = SqliteTestkit.layerMemory.pipe(Layer.orDie);
  // The mocks and the invocation scope reach the test too: the check reads the caller through the
  // thread service, as it does inside the MCP handler environment.
  const services = Layer.mergeAll(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch,
      hasReceipt: (id) => Effect.sync(() => receipts.has(id)),
      hasAcceptedReceipt: (id) => Effect.sync(() => receipts.has(id)),
      getThreadRecords,
      getThreadShell: (id: ThreadId) => {
        if (id === threadId) {
          const caller = thread === null ? null : makeProjection(thread).thread;
          return Effect.succeed(
            callerDowngraded && caller !== null
              ? ({ ...caller, runtimeMode: "read_only" } as never)
              : (caller as never),
          );
        }
        const child = options.cleanupChild?.(id);
        return Effect.succeed(
          child === undefined || child.thread.deletedAt !== null ? null : (child.thread as never),
        );
      },
      getWave: (id: ThreadId, key: string | { readonly clientRequestId: string }) => {
        if (options.waveReadFails === true)
          return Effect.fail(new OrchestratorProjectionError({ threadId: id })) as never;
        const wave = options.waves?.find((candidate) => candidate.waveId === key) ?? options.wave;
        if (wave === undefined) return Effect.undefined;
        lookupIds.push(id);
        const matched =
          typeof key === "string" ? key === wave.waveId : key.clientRequestId === options.waveKey;
        return matched
          ? Effect.succeed({ wave: {}, members: wave.members } as never)
          : Effect.undefined;
      },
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
    mockGit({
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      resolveCommit: () => Effect.succeed({ commitSha: "initial" }),
      execute: () => Effect.succeed({ stdout: "", stdoutTruncated: false } as never),
      invalidateRefs: () => Effect.void,
      ...options.checkoutGit,
      listRefs,
      listLocalBranchNames,
      localStatus,
      fetchWorktreeBaseCommit,
      createWorktree,
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
      runForThread,
      cancel: cancelSetup,
      isActive: () => Effect.succeed(options.setupActive ?? options.cleanupChild === undefined),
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
    sqlLayer,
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
  );
  const layer = WorktreeMcpService.layer.pipe(
    Layer.provide(services),
    Layer.provideMerge(services),
    Layer.provideMerge(sqlLayer),
    Layer.provideMerge(Layer.succeed(McpInvocationContext.McpInvocationContext, scope)),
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
    downgradeCaller: () => {
      callerDowngraded = true;
    },
    check: makeCheck(scope, () => checkRefused),
    refuseCheck: () => {
      checkRefused = true;
    },
    lookupIds,
    lookupFilters,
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

const callerRunId = RunId.make("worktree:caller");
const runHandoff = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.handoff(harness.scope, input, callerRunId);
  }).pipe(Effect.provide(harness.layer));

const runStatus = (harness: ReturnType<typeof makeHarness>) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.status(harness.scope);
  }).pipe(Effect.provide(harness.layer));

const runCleanupBatch = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["cleanupBatch"]>[2],
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.cleanupBatch(harness.scope, harness.check, input);
  }).pipe(Effect.provide(harness.layer));

const decodeHandoffInput = Schema.decodeUnknownEffect(WorktreeMcpHandoffInput);

describe("hobotnica_worktree_handoff", () => {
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
          Layer.provide(configTest("worktree-dirty-test-")),
          Layer.provideMerge(layerNodePlatform),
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
      });
      // Dispatch returned no run.created event, as when Stop won the race.
      expect(result.continuation).toEqual({ status: "skipped" });
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.metadata.update",
          worktreePath: "/worktrees/project/feature/continue",
          continuation: { messageId: expect.any(String), resumeRunId: callerRunId },
        }),
      );
    });
  });

  it.effect("refuses a caller without a run before it creates a checkout", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const service = yield* resolveService(harness);
      // As when only a background subagent is left: a run the user starts during setup has no owner
      // check to protect it, so neither setup nor the binding may begin.
      expectTypedFailure(
        yield* Effect.exit(service.handoff(harness.scope, { branch: "feature/idle" }, null)),
        { _tag: "WorktreeMcpFailure", code: "invalid_request" },
      );
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.runForThread).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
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
      const comparisonBase = (yield* git.statusDetailsLocal(worktreePath, {
        includeBranchChanges: true,
      })).branchChanges?.baseRef;
      expect(
        (yield* command(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`])).stdout.trim(),
      ).toBe(remoteHead);
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(configTest("handoff-remote-git-")),
          Layer.provideMerge(layerNodePlatform),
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
            continuation: { resumeRunId: callerRunId },
          });
          expect(result).toMatchObject({
            _tag: "Success",
            value: { continuation: { status: "skipped" } },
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
        service.handoff(harness.scope, { branch: "feature/guard-1" }, callerRunId),
      );
      expectTypedFailure(first, { _tag: "WorktreeMcpFailure", code: "already_in_worktree" });
      const second = yield* Effect.exit(
        service.handoff(harness.scope, { branch: "feature/guard-2" }, callerRunId),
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
        Effect.exit(service.handoff(harness.scope, { branch: "feature/race-1" }, callerRunId)),
      );
      yield* Effect.yieldNow;

      const second = yield* Effect.exit(
        service.handoff(harness.scope, { branch: "feature/race-2" }, callerRunId),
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

describe("hobotnica_worktree_status", () => {
  it.effect(
    "keeps the script outcome and bounded output for the attached worktree after release",
    () => {
      const worktreePath = "/worktrees/project/existing";
      const harness = makeHarness({ thread: { worktreePath }, setupActive: false });
      return Effect.gen(function* () {
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const service = yield* WorktreeMcpService.WorktreeMcpService;
        const status = service.status(harness.scope);
        const begin = (path: string) =>
          tracker.begin({
            threadId,
            worktreePath: path,
            branch: null,
            baseRef: null,
            stages: ["setup-script"],
            fiber: null,
            setupScript: {
              name: "Install",
              command: "vp i",
              terminalId: "setup-deps",
              async: true,
            },
          });
        yield* begin(worktreePath);
        yield* tracker.stageStatus(threadId, "setup-script", "running");
        expect((yield* status).setupActive).toBe(true);
        yield* tracker.appendTail(threadId, "setup-script", "install failed");
        yield* tracker.scriptCompleted(threadId, { exitCode: 1, durationMs: 42 });
        yield* tracker.finish(threadId, "done");
        yield* TestClock.adjust("1 minute");
        const result = yield* encodeStatus(yield* status);
        expect(result.setupActive).toBe(false);
        expect(result.setupScript).toEqual({
          status: "failed",
          name: "Install",
          terminalId: "setup-deps",
          async: true,
          exitCode: 1,
          durationMs: 42,
          detail: "exited with 1",
          tail: ["install failed"],
        });
        yield* TestClock.adjust("15 minutes");
        expect((yield* status).setupScript).toBeNull();
        yield* begin("/worktrees/project/other");
        expect((yield* status).setupScript).toBeNull();
      }).pipe(Effect.provide(Layer.merge(harness.layer, WorktreeSetupTracker.layer)));
    },
  );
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
        setupActive: true,
        scripts: [],
        pullRequests: [],
        issues: [],
      });
    });
  });
});

describe("hobotnica_worktree_list", () => {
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
      .cleanup({ ...scope, thread: undefined }, harness.check, input)
      .pipe(Effect.flip);
    expect(external.code).toBe("thread_credential_required");
    const child = yield* service
      .cleanup({ ...scope, thread: { ...scope.thread!, subagent: true } }, harness.check, input)
      .pipe(Effect.flip);
    expect(child.code).toBe("capability_denied");
    const self = yield* service.cleanup(scope, harness.check, input).pipe(Effect.flip);
    expect(self.code).toBe("invalid_request");
  }).pipe(Effect.provide(harness.layer));
});

describe("cleanup of Chief of Staff launches", () => {
  const scope = makeScope(new Set(["worktree"]));
  const targetId = ThreadId.make("mcp:launch:worktree-test");
  const branch = "feature";
  const root = "/managed/feature";
  const lineage = {
    parentThreadId: threadId,
    rootThreadId: threadId,
    relationshipToParent: "subagent",
  } as const;
  const layer = (state: TaskFoldersTestState = { workspaceRoot, thread: null }) =>
    WorktreeMcpService.layer.pipe(
      Layer.provide(layerProjectServiceTest),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.mock(GitManager.GitManager)({})),
      Layer.provide(Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({})),
      Layer.provideMerge(Layer.succeed(McpInvocationContext.McpInvocationContext, scope)),
      Layer.provideMerge(layerTaskFoldersWithGit(state, { liveProjections: true })),
      Layer.provideMerge(GitVcsDriver.layer),
      Layer.provideMerge(makeLayerTest(undefined, undefined, SqliteTestkit.layerMemory)),
    );

  const seed = Effect.fnUntraced(function* (
    caller: Partial<OrchestrationV2AppThread>,
    target: Partial<OrchestrationV2AppThread>,
  ) {
    const store = yield* ProjectionStoreV2;
    const now = yield* DateTime.now;
    for (const [id, fields] of [
      [threadId, { branch: "integration", ...caller }],
      [targetId, { branch, worktreePath: root, ...target }],
    ] as const) {
      yield* store.apply(
        events.threadCreated({
          id: `create:${id}`,
          occurredAt: now,
          payload: threadFixture({
            id,
            title: id,
            projectId: taskFoldersTestProjectId,
            modelSelection,
            createdAt: now,
            ...fields,
          }),
        }),
      );
    }
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    const cleanup = (check = makeCheck(scope)) =>
      service.cleanup(scope, check, { threadId: targetId, deleteBranch: true });
    const record = threads.dispatch({
      type: "thread.worktree-cleanup.record",
      commandId: CommandId.make("cleanup:pending"),
      threadId: targetId,
      parentThreadId: threadId,
      expectedWorktreePath: target.worktreePath ?? root,
      expectedBranch: branch,
      retireSharers: true,
      state: {
        status: "pending",
        root: target.worktreePath ?? root,
        deleteBranch: true,
        checkouts: [],
        branches: [],
      },
    });
    const demote = threads.dispatch({
      type: "thread.chief-of-staff.set",
      commandId: CommandId.make("demote"),
      threadId,
      scope: null,
    });
    const promote = threads.dispatch({
      type: "thread.chief-of-staff.set",
      commandId: CommandId.make("promote"),
      threadId: targetId,
      scope: "project",
    });
    return { cleanup, record, store, demote, promote, now };
  });

  const checkout = Effect.fnUntraced(function* (state: TaskFoldersTestState) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const folders = yield* TaskFolders.TaskFolders;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-launch-" });
    const cwd = path.join(tmp, "repo");
    yield* copyTemplateGitRepo(cwd, { files: { "README.md": "initial" } });
    state.workspaceRoot = cwd;
    const plan = yield* folders.plan({
      projectId: taskFoldersTestProjectId,
      forceTaskFolder: true,
    });
    const {
      taskFolder: { projectPath: worktreePath },
    } = yield* folders.create({
      plan: plan!,
      branch,
      projectStart: { refName: "main", baseRefName: "main" },
    });
    return { cwd, worktreePath, fs, path, git };
  });

  const directId = ThreadId.make("thread:shared-direct");
  const nestedId = ThreadId.make("thread:shared-nested");
  const taskOf = (id: ThreadId) => NodeId.make(`task:${id}`);

  /** Adds an idle thread on `worktreePath`; `task` also makes it that parent's delegated child. */
  const bind = Effect.fnUntraced(function* (
    id: ThreadId,
    fields: Partial<OrchestrationV2AppThread>,
    task?: Partial<OrchestrationV2Subagent> & { readonly threadId: ThreadId },
  ) {
    const store = yield* ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* store.apply(
      events.threadCreated({
        id: `create:${id}`,
        occurredAt: now,
        payload: threadFixture({
          id,
          title: id,
          projectId: taskFoldersTestProjectId,
          modelSelection,
          createdAt: now,
          ...fields,
        }),
      }),
    );
    if (task === undefined) return;
    yield* store.apply(
      events.subagentUpdated({
        id: `task:${id}:${task.status ?? "completed"}`,
        occurredAt: now,
        payload: subagentFixture({
          id: taskOf(id),
          parentNodeId: NodeId.make(`parent:${id}`),
          childThreadId: id,
          runId: null,
          driver,
          providerInstanceId: modelSelection.instanceId,
          origin: "app_owned",
          createdBy: "agent",
          prompt: "Review the change.",
          status: "completed",
          result: "Looks good.",
          completedAt: now,
          updatedAt: now,
          ...task,
        }),
      }),
    );
  });

  const subagentOf = (parentThreadId: ThreadId) =>
    ({ parentThreadId, rootThreadId: targetId, relationshipToParent: "subagent" }) as const;

  /** A shared-isolation child: it copied its parent's checkout and its task has settled. */
  const share = (
    id: ThreadId,
    parentThreadId: ThreadId,
    worktreePath: string,
    fields: Partial<OrchestrationV2AppThread> = {},
    task: Partial<OrchestrationV2Subagent> = {},
  ) =>
    bind(
      id,
      {
        branch,
        worktreePath,
        lineage: subagentOf(parentThreadId),
        forkedFrom: { type: "node", nodeId: taskOf(id) },
        ...fields,
      },
      { ...task, threadId: parentThreadId },
    );

  const runOf = (
    id: ThreadId,
    status: Parameters<typeof runFixture>[0]["status"],
    at: DateTime.Utc,
  ) =>
    events.runCreated({
      id: `run:${id}`,
      threadId: id,
      occurredAt: at,
      payload: runFixture({
        id: RunId.make(`run:${id}`),
        threadId: id,
        modelSelection,
        userMessageId: MessageId.make(`message:${id}`),
        status,
        requestedAt: at,
        ...(status === "completed" ? { startedAt: at, completedAt: at } : {}),
      }),
    });

  it.effect("queues cleanup and promotion in the same lock order behind the launcher", () =>
    Effect.gen(function* () {
      const { record, promote, store } = yield* seed(
        { chiefOfStaffScope: "project" },
        { launchedByThreadId: threadId },
      );
      const executor = yield* ThreadCommandExecutor;
      const { withLock } = executor;
      const requests = yield* Queue.unbounded<ThreadId>();
      const observe: typeof withLock = (id, effect) =>
        Queue.offer(requests, id).pipe(Effect.andThen(withLock(id, effect)));
      const spy = vi.spyOn(executor, "withLock").mockImplementation(observe);
      const [cleanup, promotion] = yield* withLock(
        threadId,
        Effect.gen(function* () {
          const cleanup = yield* Effect.forkChild(record);
          // Catch an inverted first request before it can deadlock the two fibers.
          expect(yield* Queue.take(requests)).toBe(targetId);
          expect(yield* Queue.take(requests)).toBe(threadId);
          const promotion = yield* Effect.forkChild(promote);
          expect(yield* Queue.take(requests)).toBe(targetId);
          return [cleanup, promotion] as const;
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
      yield* Fiber.join(cleanup);
      yield* Fiber.join(promotion);
      expect((yield* store.getThread(threadId)).chiefOfStaffScope).toBeUndefined();
      expect((yield* store.getThread(targetId)).chiefOfStaffScope).toBe("project");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("refuses cleanup after the launched thread becomes a Chief of Staff", () =>
    Effect.gen(function* () {
      const { cleanup, record, promote, store } = yield* seed(
        { chiefOfStaffScope: "global" },
        { launchedByThreadId: threadId },
      );
      const raced = yield* cleanup(
        makeCheck(scope).pipe(Effect.tap(() => promote.pipe(Effect.orDie))),
      );
      expect(raced.checkouts[0]?.reason).toContain("Chief of Staff");
      expect((yield* cleanup().pipe(Effect.flip)).code).toBe("invalid_request");
      expect(yield* record.pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
      expect((yield* store.getThread(targetId)).worktreeCleanupState).toBeUndefined();
    }).pipe(Effect.provide(layer())),
  );

  it.effect("keeps an idle launched watcher unfenced so it can receive its wake", () =>
    Effect.gen(function* () {
      const { cleanup, record, store, now } = yield* seed(
        { chiefOfStaffScope: "project" },
        { launchedByThreadId: threadId },
      );
      const watches = yield* ThreadWatchStore.ThreadWatchStore;
      const reactor = yield* ThreadWatchReactor.ThreadWatchReactor;
      const run = runFixture({
        id: RunId.make("run:watched"),
        threadId,
        modelSelection,
        userMessageId: MessageId.make("message:watched"),
        status: "running",
        requestedAt: now,
        startedAt: now,
      });
      yield* store.apply(
        events.runCreated({ id: "watched", threadId, occurredAt: now, payload: run }),
      );
      const watch = {
        watchId: "watch:outgoing",
        watcherThreadId: targetId,
        targetThreadId: threadId,
        targetRunId: run.id,
        createdAt: DateTime.formatIso(now),
      };
      const raced = yield* cleanup(
        makeCheck(scope).pipe(Effect.tap(() => watches.create(watch).pipe(Effect.orDie))),
      );
      expect(raced.checkouts[0]?.reason).toContain("watching another thread");
      expect(yield* cleanup().pipe(Effect.flip)).toMatchObject({ code: "operation_failed" });
      expect(yield* record.pipe(Effect.flip)).toMatchObject({ reason: "busy" });
      expect((yield* store.getThread(targetId)).worktreeCleanupState).toBeUndefined();
      yield* store.apply(
        events.runUpdated({
          id: "settled",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        }),
      );
      yield* reactor.evaluateWatch(Option.getOrThrow(yield* watches.getById(watch.watchId)));
      const { messages } = yield* store.getThreadRecords(targetId, ["messages"]);
      expect(messages[0]?.notification?.source).toMatchObject({
        kind: "thread_watch",
        watchId: watch.watchId,
        eventKind: "settled",
      });
    }).pipe(
      Effect.provide(
        ThreadWatchReactor.layer.pipe(
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(environmentId),
            }),
          ),
          Layer.provideMerge(ThreadWatchStore.layer),
          Layer.provideMerge(layer()),
        ),
      ),
    ),
  );

  it.effect.each(["demoted", "deleted"] as const)(
    "only the local owner can delete a pending launch after its launcher is %s",
    (scenario) =>
      Effect.gen(function* () {
        const { record, store, demote } = yield* seed(
          { chiefOfStaffScope: "project" },
          { launchedByThreadId: threadId },
        );
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const remove = (id: ThreadId) =>
          threads.dispatch({
            type: "thread.delete",
            threadId: id,
            commandId: CommandId.make(`delete:${id}`),
          });
        yield* record;
        expect(yield* remove(targetId).pipe(Effect.flip)).toMatchObject({ reason: "busy" });
        if (scenario === "demoted") yield* demote;
        else yield* remove(threadId);
        const delegated = remove(targetId).pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        expect(yield* delegated.pipe(Effect.flip)).toMatchObject({ reason: "busy" });
        yield* remove(targetId);
        expect((yield* store.getThread(targetId)).deletedAt).not.toBeNull();
      }).pipe(Effect.provide(layer())),
  );

  it.effect.each(["project", "global", "subagent"] as const)(
    "requires an independent merge ref before removing the checkout and branch (%s)",
    (scenario) => {
      const state: TaskFoldersTestState = { workspaceRoot, thread: null };
      return Effect.gen(function* () {
        const { cwd, worktreePath, fs, path, git } = yield* checkout(state);
        const { cleanup, store } =
          scenario === "subagent"
            ? yield* seed(
                {},
                {
                  worktreePath,
                  lineage,
                  forkedFrom: { type: "node", nodeId: NodeId.make("node:child") },
                },
              )
            : yield* seed(
                {
                  chiefOfStaffScope: scenario,
                  projectId: scenario === "global" ? projectId : taskFoldersTestProjectId,
                },
                { worktreePath, launchedByThreadId: threadId },
              );
        yield* fs.writeFileString(path.join(worktreePath, "README.md"), "landed");
        yield* git.execute({
          cwd: worktreePath,
          operation: "test",
          args: ["commit", "-am", "work"],
        });
        const unmerged = { status: "kept", reason: expect.stringContaining("not integrated") };
        expect((yield* cleanup()).checkouts[0]).toMatchObject(unmerged);
        yield* git.execute({ cwd, operation: "test", args: ["branch", "integration", branch] });
        if (scenario === "global") {
          // A launcher in a different project cannot prove a merge by branch name.
          expect((yield* cleanup()).checkouts[0]).toMatchObject(unmerged);
          yield* git.execute({ cwd, operation: "test", args: ["merge", "--ff-only", branch] });
        }
        const removed = { path: worktreePath, status: "removed" };
        expect(yield* cleanup()).toEqual({ checkouts: [removed], branches: [removed] });
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect(yield* git.listLocalBranchNames(cwd)).not.toContain(branch);
        expect((yield* store.getThread(targetId)).worktreeCleanupState?.status).toBe("completed");
        expect((yield* cleanup()).checkouts[0]?.status).toBe("already_removed");
      }).pipe(Effect.provide(layer(state)));
    },
  );

  it.effect.each(["checkout", "branch"] as const)(
    "stops before removing the %s when the launcher loses its role after the fence",
    (removal) => {
      const state: TaskFoldersTestState = { workspaceRoot, thread: null };
      return Effect.gen(function* () {
        const { cwd, worktreePath, fs, git } = yield* checkout(state);
        const { cleanup, store, demote } = yield* seed(
          { chiefOfStaffScope: "project" },
          { worktreePath, launchedByThreadId: threadId },
        );
        const check = makeCheck(scope).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              const fence = (yield* store.getThread(targetId)).worktreeCleanupState;
              if (
                fence?.status === "pending" &&
                (removal === "checkout" || fence.checkouts[0]?.status === "removed")
              )
                yield* demote;
            }).pipe(Effect.orDie),
          ),
        );
        const result = yield* cleanup(check);
        expect((yield* store.getThread(threadId)).chiefOfStaffScope).toBeUndefined();
        expect(yield* fs.exists(worktreePath)).toBe(removal === "checkout");
        expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
        if (removal === "checkout") {
          expect(result.reconciliationPending).toBe(true);
        } else {
          expect(result.branches[0]?.status).toBe("kept");
          expect(result.reconciliationPending).toBeUndefined();
          expect((yield* store.getThread(targetId)).worktreeCleanupState).toMatchObject({
            status: "completed",
            checkouts: [{ status: "removed" }],
            branches: [{ status: "kept" }],
          });
        }
      }).pipe(Effect.provide(layer(state)));
    },
  );

  it.effect("rechecks the launcher after saving branch deletion intent", () => {
    const state: TaskFoldersTestState = { workspaceRoot, thread: null };
    return Effect.gen(function* () {
      const { cwd, worktreePath, git } = yield* checkout(state);
      const { cleanup, store, demote } = yield* seed(
        { chiefOfStaffScope: "project" },
        { worktreePath, launchedByThreadId: threadId },
      );
      const folders = yield* TaskFolderStore;
      const { put } = folders;
      const saved = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const spy = vi
        .spyOn(folders, "put")
        .mockImplementation((folder) =>
          put(folder).pipe(
            Effect.andThen(Deferred.succeed(saved, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        );
      const fiber = yield* Effect.forkChild(
        cleanup().pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore()))),
      );
      yield* Effect.raceFirst(
        Deferred.await(saved),
        Fiber.join(fiber).pipe(
          Effect.andThen(Effect.die("Cleanup skipped branch deletion intent.")),
        ),
      );
      yield* demote;
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(fiber);
      expect(result.checkouts[0]?.status).toBe("removed");
      expect(result.branches[0]).toMatchObject({
        status: "kept",
        reason: expect.stringContaining("Chief of Staff"),
      });
      expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
      expect((yield* store.getThread(targetId)).worktreeCleanupState?.status).toBe("completed");
    }).pipe(Effect.provide(layer(state)));
  });

  it.effect.each(["ordinary", "demoted", "foreign", "archived", "nested"] as const)(
    "enforces ownership in both MCP and the cleanup command (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { cleanup, record, demote, store } = yield* seed(
          {
            ...(scenario === "ordinary" ? {} : { chiefOfStaffScope: "project" }),
            archivedAt: scenario === "archived" ? yield* DateTime.now : null,
          },
          {
            launchedByThreadId:
              scenario === "foreign" ? ThreadId.make("another-launcher") : threadId,
            ...(scenario === "nested" ? { lineage } : {}),
          },
        );
        yield* share(directId, targetId, root);
        if (scenario === "demoted") yield* demote;
        expect((yield* cleanup().pipe(Effect.flip)).code).toBe(
          scenario === "foreign" || scenario === "nested" ? "invalid_request" : "capability_denied",
        );
        expect(yield* record.pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
        for (const id of [targetId, directId])
          expect((yield* store.getThread(id)).worktreeCleanupState).toBeUndefined();
      }).pipe(Effect.provide(layer())),
  );

  it.effect.each([
    "queued",
    "preparing",
    "starting",
    "running",
    "waiting",
    "subagent",
    "request",
  ] as const)(
    "refuses busy launched threads before Git and under the dispatch locks (%s)",
    (work) =>
      Effect.gen(function* () {
        const { cleanup, record, store, now } = yield* seed(
          { chiefOfStaffScope: "global" },
          { launchedByThreadId: threadId },
        );
        const event = { id: "busy", threadId: targetId, occurredAt: now };
        const nodeId = NodeId.make("node:busy");
        if (work === "subagent") {
          yield* store.apply(
            events.subagentUpdated({
              ...event,
              payload: subagentFixture({
                id: nodeId,
                threadId: targetId,
                parentNodeId: NodeId.make("parent"),
                runId: null,
                driver,
                providerInstanceId: modelSelection.instanceId,
                origin: "app_owned",
                createdBy: "agent",
                prompt: "work",
                status: "running",
                updatedAt: now,
              }),
            }),
          );
        } else if (work === "request") {
          yield* store.apply(
            events.runtimeRequestUpdated({
              ...event,
              payload: {
                id: RuntimeRequestId.make("request"),
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            }),
          );
        } else {
          yield* store.apply(
            events.runCreated({
              ...event,
              payload: runFixture({
                id: RunId.make("run:busy"),
                threadId: targetId,
                modelSelection,
                userMessageId: MessageId.make("message"),
                status: work,
                requestedAt: now,
              }),
            }),
          );
        }
        expect(yield* cleanup().pipe(Effect.flip)).toMatchObject({
          message: expect.stringContaining("active or pending work"),
        });
        expect(yield* record.pipe(Effect.flip)).toMatchObject({ reason: "busy" });
        expect((yield* store.getThread(targetId)).worktreeCleanupState).toBeUndefined();
      }).pipe(Effect.provide(layer())),
  );

  it.effect.each(["launched", "delegated"] as const)(
    "removes a merged checkout with the finished subagents that share it (%s)",
    (scenario) => {
      const state: TaskFoldersTestState = { workspaceRoot, thread: null };
      return Effect.gen(function* () {
        const { cwd, worktreePath, fs, git } = yield* checkout(state);
        const { cleanup, store, now } =
          scenario === "launched"
            ? yield* seed(
                { chiefOfStaffScope: "project" },
                { worktreePath, launchedByThreadId: threadId },
              )
            : yield* seed(
                {},
                {
                  worktreePath,
                  lineage,
                  forkedFrom: { type: "node", nodeId: NodeId.make("node:child") },
                },
              );
        const archivedId = ThreadId.make("thread:shared-archived");
        const nativeId = ThreadId.make("thread:shared-native");
        yield* share(directId, targetId, worktreePath);
        yield* share(nestedId, directId, worktreePath);
        yield* share(archivedId, targetId, worktreePath, { archivedAt: now });
        // A provider's own subagent rests as idle instead of settling.
        yield* share(
          nativeId,
          targetId,
          worktreePath,
          { creationSource: "provider" },
          { origin: "provider_native", status: "idle", result: null, completedAt: null },
        );
        for (const id of [directId, nestedId]) yield* store.apply(runOf(id, "completed", now));

        const removed = { path: worktreePath, status: "removed" };
        expect(yield* cleanup()).toEqual({ checkouts: [removed], branches: [removed] });
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect(yield* git.listLocalBranchNames(cwd)).not.toContain(branch);
        expect((yield* store.getThread(targetId)).worktreeCleanupState).toMatchObject({
          status: "completed",
          checkouts: [removed],
        });
        for (const id of [directId, nestedId, archivedId, nativeId])
          expect((yield* store.getThread(id)).worktreeCleanupState).toEqual({
            status: "completed",
            root: expect.any(String),
            deleteBranch: true,
            checkouts: [],
            branches: [],
          });

        const threads = yield* ThreadManagementService.ThreadManagementService;
        for (const [id, parentId] of [
          [directId, targetId],
          [nestedId, directId],
        ] as const) {
          const from = { createdBy: "user", creationSource: "web" } as const;
          const message = {
            ...from,
            threadId: id,
            messageId: MessageId.make(`late:${id}`),
            text: "Continue.",
            attachments: [],
          };
          const fenced = { reason: "busy", cause: expect.stringContaining("fenced for cleanup") };
          expect(
            yield* threads
              .dispatch({
                ...message,
                type: "message.dispatch",
                commandId: CommandId.make(`dispatch:${id}`),
                dispatchMode: { type: "start_immediately" },
              })
              .pipe(Effect.flip),
          ).toMatchObject(fenced);
          expect(
            yield* threads
              .dispatch({
                ...from,
                type: "thread.fork",
                commandId: CommandId.make(`fork:${id}`),
                sourceThreadId: id,
                targetThreadId: ThreadId.make(`fork:${id}`),
                sourcePoint: { type: "run", runId: RunId.make(`run:${id}`) },
              })
              .pipe(Effect.flip),
          ).toMatchObject(fenced);
          // A send restores a missing checkout before it dispatches.
          expect(
            yield* threads
              .sendToThread({
                ...message,
                projectId: taskFoldersTestProjectId,
                commandId: CommandId.make(`send:${id}`),
                mode: "auto",
              })
              .pipe(Effect.flip),
          ).toMatchObject({
            _tag: "ThreadManagementWorktreeRestoreError",
            cause: { cause: "Thread workspace changed or is fenced for cleanup." },
          });
          expect(
            yield* threads
              .dispatch({
                type: "thread.delegatedTask.resume",
                commandId: CommandId.make(`resume:${id}`),
                threadId: parentId,
                taskId: taskOf(id),
                expectedSourceRunId: RunId.make(`run:${id}`),
              })
              .pipe(Effect.flip),
          ).toMatchObject({ reason: "invalid" });
          expect((yield* store.getThreadRecords(id, ["runs"])).runs).toHaveLength(1);
        }
        expect(yield* fs.exists(worktreePath)).toBe(false);

        // Nothing is left to reconcile for a retired subagent, so its thread can go.
        yield* threads.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:nested"),
          threadId: nestedId,
        });
        expect((yield* store.getThread(nestedId)).deletedAt).not.toBeNull();
      }).pipe(Effect.provide(layer(state)));
    },
  );

  const sharedWork = [
    "queued",
    "preparing",
    "starting",
    "running",
    "waiting",
    "own task",
    "request",
    "watch",
    "operator action",
    "background task",
    "unsettled task",
    "paused task",
    "resumable cancelled task",
    "idle task",
    "outbox",
    "live session",
    "setup",
    "script",
  ] as const;
  it.effect.each(
    sharedWork.flatMap((work) => [
      { work, depth: "direct" as const },
      { work, depth: "nested" as const },
    ]),
  )("keeps the checkout while a $depth shared subagent has work ($work)", ({ work, depth }) => {
    const state: TaskFoldersTestState = { workspaceRoot, thread: null };
    return Effect.gen(function* () {
      const { cwd, worktreePath, fs, git } = yield* checkout(state);
      const { cleanup, record, store, now } = yield* seed(
        { chiefOfStaffScope: "project" },
        { worktreePath, launchedByThreadId: threadId },
      );
      const busyId = depth === "direct" ? directId : nestedId;
      const runId = RunId.make(`run:${busyId}`);
      const pause = {
        sourceRunId: runId,
        reason: "turn_limit",
        partialSummary: null,
        requiredNativeSessionId: null,
        canContinueInSession: true,
        remainingContinuations: 1,
      } as const;
      const heldTask: Partial<OrchestrationV2Subagent> =
        work === "unsettled task"
          ? { status: "running", result: null, completedAt: null }
          : work === "paused task"
            ? { status: "waiting", workState: "paused", pause, result: null, completedAt: null }
            : work === "resumable cancelled task"
              ? { status: "cancelled", workState: "paused", pause }
              : work === "idle task"
                ? { status: "idle", result: null, completedAt: null }
                : {};
      yield* share(directId, targetId, worktreePath, {}, depth === "direct" ? heldTask : {});
      yield* share(nestedId, directId, worktreePath, {}, depth === "nested" ? heldTask : {});
      switch (work) {
        case "queued":
        case "preparing":
        case "starting":
        case "running":
        case "waiting":
          yield* store.apply(runOf(busyId, work, now));
          break;
        case "own task":
          yield* bind(
            ThreadId.make("thread:elsewhere"),
            { lineage: subagentOf(busyId) },
            { threadId: busyId, status: "running", result: null, completedAt: null },
          );
          break;
        case "request":
          yield* store.apply(
            events.runtimeRequestUpdated({
              id: "request",
              threadId: busyId,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make("request"),
                nodeId: NodeId.make("node:request"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            }),
          );
          break;
        case "watch":
          yield* store.apply(runOf(threadId, "running", now));
          yield* (yield* ThreadWatchStore.ThreadWatchStore).create({
            watchId: "watch:shared",
            watcherThreadId: busyId,
            targetThreadId: threadId,
            targetRunId: RunId.make(`run:${threadId}`),
            createdAt: DateTime.formatIso(now),
          });
          break;
        case "operator action":
        case "background task": {
          const { getShellSnapshot } = store;
          const pending: Partial<OrchestrationV2ThreadShell> =
            work === "operator action"
              ? { pendingOperatorActionCount: 1 }
              : {
                  pendingBackgroundTasks: [
                    { taskId: "monitor", description: "Watching CI", kind: "monitor" },
                  ],
                };
          vi.spyOn(store, "getShellSnapshot").mockImplementation((input) =>
            getShellSnapshot(input).pipe(
              Effect.map((snapshot) => ({
                ...snapshot,
                threads: snapshot.threads.map((shell) =>
                  shell.id === busyId ? { ...shell, ...pending } : shell,
                ),
              })),
            ),
          );
          break;
        }
        case "outbox":
          yield* (yield* EffectOutboxV2).enqueue([
            {
              id: "effect:shared",
              commandId: CommandId.make("command:shared"),
              threadId: busyId,
              request: { type: "provider-runtime.continue", sourceRunId: runId },
            },
          ]);
          break;
        case "live session": {
          const id = ProviderSessionId.make("session:shared");
          yield* store.apply({
            id: EventId.make("session:shared"),
            type: "provider-session.attached",
            threadId: busyId,
            occurredAt: now,
            payload: {
              id,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "ready",
              cwd: worktreePath,
              model: null,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });
          vi.spyOn(yield* ProviderSessionManagerV2, "isLive").mockImplementation((sessionId) =>
            Effect.succeed(sessionId === id),
          );
          break;
        }
        case "setup": {
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const release = yield* tracker.holdWorkspace(busyId);
          yield* Effect.addFinalizer(() => release);
          break;
        }
        case "script":
          vi.spyOn(yield* WorktreeSetupRunner.WorktreeSetupRunner, "isActive").mockImplementation(
            (id) => Effect.succeed(id === busyId),
          );
          break;
        case "unsettled task":
        case "paused task":
        case "resumable cancelled task":
        case "idle task":
          break;
      }
      // An active task row is work of the thread that delegated it, so that thread is named.
      const parentHolds =
        work === "unsettled task" || work === "paused task" || work === "resumable cancelled task";
      const reason =
        work === "script"
          ? "A project script is still active."
          : parentHolds && depth === "direct"
            ? "still has active or pending work."
            : `Subagent ${parentHolds ? directId : busyId} shares this worktree`;
      // Work the target records itself is refused before Git, as an error instead of an outcome.
      const kept = yield* cleanup().pipe(
        Effect.catch(({ message }) =>
          Effect.succeed({ checkouts: [{ path: worktreePath, status: "kept", reason: message }] }),
        ),
      );
      expect(kept).toMatchObject({
        checkouts: [
          { path: worktreePath, status: "kept", reason: expect.stringContaining(reason) },
        ],
      });
      expect(kept).not.toHaveProperty("reconciliationPending");
      // The setup runner is read before the command; everything else also holds under the locks.
      if (work !== "script")
        expect(yield* record.pipe(Effect.flip)).toMatchObject({ reason: "busy" });
      for (const id of [targetId, directId, nestedId])
        expect((yield* store.getThread(id)).worktreeCleanupState).toBeUndefined();
      expect(yield* fs.exists(worktreePath)).toBe(true);
      expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
    }).pipe(
      Effect.ensuring(Effect.sync(() => vi.restoreAllMocks())),
      Effect.provide(
        Layer.mergeAll(ThreadWatchStore.layer, WorktreeSetupTracker.layer).pipe(
          Layer.provideMerge(layer(state)),
        ),
      ),
    );
  });

  it.effect.each([
    "unrelated",
    "archived",
    "same launcher",
    "fork",
    "fork of a shared subagent",
    "subagent of a fork",
    "side chat",
    "missing parent",
    "lineage cycle",
    "launcher",
    "Chief of Staff",
    "subfolder",
  ] as const)(
    "keeps the checkout for an idle thread outside the subagent tree (%s)",
    (scenario) => {
      const state: TaskFoldersTestState = { workspaceRoot, thread: null };
      return Effect.gen(function* () {
        const { cwd, worktreePath, fs, path, git } = yield* checkout(state);
        const { cleanup, store, now } = yield* seed(
          {
            chiefOfStaffScope: "project",
            ...(scenario === "launcher" ? { worktreePath } : {}),
          },
          { worktreePath, launchedByThreadId: threadId },
        );
        yield* share(directId, targetId, worktreePath);
        const otherId = ThreadId.make("thread:other");
        const other = { branch, worktreePath };
        const forkOf = (parentThreadId: ThreadId) => ({
          ...other,
          lineage: {
            parentThreadId,
            rootThreadId: targetId,
            relationshipToParent: "fork" as const,
          },
        });
        switch (scenario) {
          case "unrelated":
            yield* bind(otherId, other);
            break;
          case "archived":
            yield* bind(otherId, { ...other, archivedAt: now });
            break;
          case "same launcher":
            yield* bind(otherId, { ...other, launchedByThreadId: threadId });
            break;
          case "fork":
            yield* bind(otherId, forkOf(targetId));
            break;
          case "fork of a shared subagent":
            yield* bind(otherId, forkOf(directId));
            break;
          case "subagent of a fork":
            yield* bind(ThreadId.make("thread:fork"), {
              ...forkOf(targetId),
              branch: null,
              worktreePath: null,
            });
            yield* share(otherId, ThreadId.make("thread:fork"), worktreePath);
            break;
          case "side chat":
            yield* bind(otherId, {
              ...other,
              lineage: { ...forkOf(targetId).lineage, sideChat: true },
            });
            break;
          case "missing parent":
            yield* bind(otherId, { ...other, lineage: subagentOf(ThreadId.make("thread:gone")) });
            break;
          case "lineage cycle":
            yield* bind(otherId, { ...other, lineage: subagentOf(nestedId) });
            yield* bind(nestedId, { ...other, lineage: subagentOf(otherId) });
            break;
          case "launcher":
            break;
          case "Chief of Staff":
            yield* share(otherId, targetId, worktreePath, { chiefOfStaffScope: "project" });
            break;
          case "subfolder":
            // A binding inside the checkout is not a copy of the parent's workspace.
            yield* share(otherId, targetId, path.join(worktreePath, "packages"));
            break;
        }
        expect((yield* cleanup()).checkouts).toEqual([
          { path: worktreePath, status: "kept", reason: "Another thread binds this worktree." },
        ]);
        for (const id of [targetId, directId])
          expect((yield* store.getThread(id)).worktreeCleanupState).toBeUndefined();
        expect(yield* fs.exists(worktreePath)).toBe(true);
        expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
      }).pipe(Effect.provide(layer(state)));
    },
  );

  it.effect.each(["unrelated", "archived", "own worktree"] as const)(
    "keeps the branch for a thread that uses only its name (%s)",
    (scenario) => {
      const state: TaskFoldersTestState = { workspaceRoot, thread: null };
      return Effect.gen(function* () {
        const { cwd, worktreePath, fs, path, git } = yield* checkout(state);
        const { cleanup, store, now } = yield* seed(
          { chiefOfStaffScope: "project" },
          { worktreePath, launchedByThreadId: threadId },
        );
        yield* share(directId, targetId, worktreePath);
        const otherId = ThreadId.make("thread:other");
        if (scenario === "own worktree")
          yield* share(otherId, targetId, path.join(path.dirname(worktreePath), "own"));
        else yield* bind(otherId, { branch, archivedAt: scenario === "archived" ? now : null });
        const result = yield* cleanup();
        expect(result.checkouts[0]?.status).toBe("removed");
        expect(result.branches).toEqual([
          { path: worktreePath, status: "kept", reason: "Another thread uses this branch name." },
        ]);
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
        expect((yield* store.getThread(directId)).worktreeCleanupState?.status).toBe("completed");
        expect((yield* store.getThread(otherId)).worktreeCleanupState).toBeUndefined();
      }).pipe(Effect.provide(layer(state)));
    },
  );

  it.effect.each(["starts work", "joins", "forks", "subdirectory"] as const)(
    "refuses the fence when a thread %s while cleanup waits for its locks",
    (race) =>
      Effect.gen(function* () {
        const { record, store, now } = yield* seed(
          { chiefOfStaffScope: "project" },
          { launchedByThreadId: threadId },
        );
        yield* share(directId, targetId, root);
        const executor = yield* ThreadCommandExecutor;
        const { withLock } = executor;
        const requests = yield* Queue.unbounded<ThreadId>();
        const observe: typeof withLock = (id, effect) =>
          Queue.offer(requests, id).pipe(Effect.andThen(withLock(id, effect)));
        const spy = vi.spyOn(executor, "withLock").mockImplementation(observe);
        const fiber = yield* withLock(
          directId,
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(Effect.flip(record));
            while ((yield* Queue.take(requests)) !== directId);
            if (race === "joins") yield* share(nestedId, directId, root);
            else if (race === "forks")
              yield* bind(ThreadId.make("thread:late-fork"), {
                branch,
                worktreePath: root,
                lineage: {
                  parentThreadId: directId,
                  rootThreadId: targetId,
                  relationshipToParent: "fork",
                },
              });
            else if (race === "subdirectory")
              yield* bind(ThreadId.make("thread:late-subdir"), {
                branch,
                worktreePath: `${root}/packages`,
                lineage: subagentOf(directId),
              });
            else yield* store.apply(runOf(directId, "queued", now));
            return fiber;
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
        expect(yield* Fiber.join(fiber)).toMatchObject({
          reason: "busy",
          cause: expect.stringContaining(
            race === "forks" || race === "subdirectory"
              ? "Another thread binds this worktree."
              : race === "joins"
                ? nestedId
                : directId,
          ),
        });
        for (const id of [targetId, directId])
          expect((yield* store.getThread(id)).worktreeCleanupState).toBeUndefined();
      }).pipe(Effect.provide(layer())),
  );

  it.effect("does not let progress writes or a demoted launcher retire a latecomer sharer", () => {
    const state: TaskFoldersTestState = { workspaceRoot, thread: null };
    return Effect.gen(function* () {
      const { cwd, worktreePath, fs, git } = yield* checkout(state);
      const { cleanup, store, demote } = yield* seed(
        { chiefOfStaffScope: "project" },
        { worktreePath, launchedByThreadId: threadId },
      );
      yield* share(directId, targetId, worktreePath);
      const threads = yield* ThreadManagementService.ThreadManagementService;
      // Join a latecomer right after git worktree remove, before the progress write lands.
      let joined = false;
      const { dispatch } = threads;
      const spy = vi.spyOn(threads, "dispatch").mockImplementation((command) =>
        !joined &&
        command.type === "thread.worktree-cleanup.record" &&
        command.state.checkouts.some((entry) => entry.status === "removed")
          ? Effect.sync(() => {
              joined = true;
            }).pipe(
              Effect.andThen(
                share(nestedId, directId, worktreePath).pipe(
                  Effect.provideService(ProjectionStoreV2, store),
                  Effect.orDie,
                ),
              ),
              Effect.andThen(dispatch(command)),
            )
          : dispatch(command),
      );
      const result = yield* cleanup().pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
      expect(joined).toBe(true);
      expect(result.checkouts[0]?.status).toBe("removed");
      expect(result.branches).toEqual([
        {
          path: worktreePath,
          status: "kept",
          reason: `Subagent ${nestedId} shares this worktree and still has active or pending work.`,
        },
      ]);
      expect(yield* fs.exists(worktreePath)).toBe(false);
      expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
      expect((yield* store.getThread(nestedId)).worktreeCleanupState).toBeUndefined();

      // A demoted launcher can record progress without retireSharers, never expand the fence.
      const secondTarget = ThreadId.make("mcp:launch:demoted-retry");
      const secondRoot = "/managed/demoted-retry";
      const now = yield* DateTime.now;
      yield* store.apply(
        events.threadCreated({
          id: `create:${secondTarget}`,
          occurredAt: now,
          payload: threadFixture({
            id: secondTarget,
            title: secondTarget,
            projectId: taskFoldersTestProjectId,
            modelSelection,
            createdAt: now,
            branch,
            worktreePath: secondRoot,
            launchedByThreadId: threadId,
          }),
        }),
      );
      const pendingState = {
        status: "pending" as const,
        root: secondRoot,
        deleteBranch: true,
        checkouts: [],
        branches: [],
      };
      yield* threads.dispatch({
        type: "thread.worktree-cleanup.record",
        commandId: CommandId.make("demoted:open"),
        threadId: secondTarget,
        parentThreadId: threadId,
        expectedWorktreePath: secondRoot,
        expectedBranch: branch,
        retireSharers: true,
        state: pendingState,
      });
      const lateId = ThreadId.make("thread:late-demoted");
      yield* share(lateId, secondTarget, secondRoot);
      yield* demote;
      expect(
        yield* threads
          .dispatch({
            type: "thread.worktree-cleanup.record",
            commandId: CommandId.make("demoted:expand"),
            threadId: secondTarget,
            parentThreadId: threadId,
            expectedWorktreePath: secondRoot,
            expectedBranch: branch,
            retireSharers: true,
            state: pendingState,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "invalid" });
      yield* threads.dispatch({
        type: "thread.worktree-cleanup.record",
        commandId: CommandId.make("demoted:progress"),
        threadId: secondTarget,
        parentThreadId: threadId,
        expectedWorktreePath: secondRoot,
        expectedBranch: branch,
        state: { ...pendingState, status: "completed" },
      });
      expect((yield* store.getThread(lateId)).worktreeCleanupState).toBeUndefined();
    }).pipe(Effect.provide(layer(state)));
  });

  it.effect.each(["same branch", "null branch", "checked out elsewhere"] as const)(
    "rechecks branch users and git occupancy after saving branch deletion intent (%s)",
    (scenario) => {
      const state: TaskFoldersTestState = { workspaceRoot, thread: null };
      return Effect.gen(function* () {
        const { cwd, worktreePath, fs, git } = yield* checkout(state);
        const { cleanup, store } = yield* seed(
          { chiefOfStaffScope: "project" },
          { worktreePath, launchedByThreadId: threadId },
        );
        yield* share(directId, targetId, worktreePath);
        const folders = yield* TaskFolderStore;
        const { put } = folders;
        const saved = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const spy = vi
          .spyOn(folders, "put")
          .mockImplementation((folder) =>
            put(folder).pipe(
              Effect.andThen(Deferred.succeed(saved, undefined)),
              Effect.andThen(Deferred.await(release)),
            ),
          );
        const fiber = yield* Effect.forkChild(
          cleanup().pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore()))),
        );
        yield* Effect.raceFirst(
          Deferred.await(saved),
          Fiber.join(fiber).pipe(
            Effect.andThen(Effect.die("Cleanup skipped branch deletion intent.")),
          ),
        );
        if (scenario === "checked out elsewhere") {
          yield* git.execute({
            operation: "test.checkoutBranch",
            cwd,
            args: ["checkout", branch],
          });
        } else {
          yield* share(
            nestedId,
            directId,
            worktreePath,
            scenario === "null branch" ? { branch: null } : {},
          );
        }
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(fiber);
        expect(result.checkouts[0]?.status).toBe("removed");
        expect(result.branches).toEqual([
          {
            path: worktreePath,
            status: "kept",
            reason:
              scenario === "checked out elsewhere"
                ? "Branch is checked out elsewhere."
                : `Subagent ${nestedId} shares this worktree and still has active or pending work.`,
          },
        ]);
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
        if (scenario !== "checked out elsewhere")
          expect((yield* store.getThread(nestedId)).worktreeCleanupState).toBeUndefined();
      }).pipe(Effect.provide(layer(state)));
    },
  );

  it.effect(
    "reauthorizes after the final sharer script check and blocks rebinding onto a fenced checkout",
    () => {
      const state: TaskFoldersTestState = { workspaceRoot, thread: null };
      return Effect.gen(function* () {
        const { cwd, worktreePath, fs, git } = yield* checkout(state);
        const { cleanup, demote, store } = yield* seed(
          { chiefOfStaffScope: "project" },
          { worktreePath, launchedByThreadId: threadId },
        );
        yield* share(directId, targetId, worktreePath);
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const bystanderId = ThreadId.make("thread:rebind-bystander");
        yield* bind(bystanderId, { branch: null, worktreePath: null });
        const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
        // Demote the launcher during the final sharer check right before git worktree remove,
        // and verify another thread cannot bind onto the pending checkout in flight.
        let sharerChecks = 0;
        let rebindResult: unknown = null;
        const runnerSpy = vi.spyOn(runner, "isActive").mockImplementation((id) =>
          Effect.gen(function* () {
            if (id !== directId) return false;
            sharerChecks += 1;
            if (sharerChecks === 4) {
              rebindResult = yield* threads
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make("rebind:fenced"),
                  threadId: bystanderId,
                  worktreePath: `${worktreePath}/packages`,
                })
                .pipe(Effect.flip);
              yield* demote;
            }
            return false;
          }).pipe(Effect.orDie),
        );
        const result = yield* cleanup().pipe(
          Effect.ensuring(Effect.sync(() => runnerSpy.mockRestore())),
        );
        expect(sharerChecks).toBe(4);
        expect(rebindResult).toMatchObject({
          reason: "busy",
          cause: expect.stringContaining("fenced for cleanup"),
        });
        expect(result.checkouts).toEqual([
          {
            path: worktreePath,
            status: "kept",
            reason: expect.stringContaining("Chief of Staff"),
          },
        ]);
        expect(yield* fs.exists(worktreePath)).toBe(true);
        expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
        expect((yield* store.getThread(bystanderId)).worktreePath).toBeNull();
      }).pipe(Effect.provide(layer(state)));
    },
  );

  it.effect("rechecks a sharer's project script after the second inspection before removal", () => {
    const state: TaskFoldersTestState = { workspaceRoot, thread: null };
    return Effect.gen(function* () {
      const { cwd, worktreePath, fs, git } = yield* checkout(state);
      const { cleanup, store } = yield* seed(
        { chiefOfStaffScope: "project" },
        { worktreePath, launchedByThreadId: threadId },
      );
      yield* share(directId, targetId, worktreePath);
      const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
      // 1: initial checkBindings, 2: pre-fence, 3: pre-inspect, 4: post-inspect right before remove.
      let sharerChecks = 0;
      const runnerSpy = vi.spyOn(runner, "isActive").mockImplementation((id) =>
        Effect.sync(() => {
          if (id !== directId) return false;
          sharerChecks += 1;
          return sharerChecks >= 4;
        }),
      );
      const result = yield* cleanup().pipe(
        Effect.ensuring(Effect.sync(() => runnerSpy.mockRestore())),
      );
      expect(sharerChecks).toBe(4);
      expect(result.checkouts).toEqual([
        { path: worktreePath, status: "kept", reason: "A project script is still active." },
      ]);
      expect(yield* fs.exists(worktreePath)).toBe(true);
      expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
      expect((yield* store.getThread(directId)).worktreeCleanupState?.status).toBe("completed");
    }).pipe(Effect.provide(layer(state)));
  });

  it.effect.each([
    "missing parent task",
    "active follow-up task",
    "autoResumePending completed task",
  ] as const)("refuses a shared subagent without affirmative parent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      const { record, store, now } = yield* seed(
        { chiefOfStaffScope: "project" },
        { launchedByThreadId: threadId },
      );
      if (scenario === "missing parent task") {
        yield* bind(directId, { branch, worktreePath: root, lineage: subagentOf(targetId) });
      } else if (scenario === "autoResumePending completed task") {
        yield* share(directId, targetId, root, {}, { autoResumePending: true });
      } else {
        yield* share(directId, targetId, root);
        yield* store.apply(
          events.subagentUpdated({
            id: "task:followup-running",
            occurredAt: now,
            payload: subagentFixture({
              id: NodeId.make("task:followup-running"),
              threadId: targetId,
              parentNodeId: NodeId.make("parent:followup"),
              childThreadId: directId,
              runId: null,
              driver,
              providerInstanceId: modelSelection.instanceId,
              origin: "app_owned",
              createdBy: "agent",
              prompt: "Follow-up",
              status: "running",
              result: null,
              completedAt: null,
              updatedAt: now,
            }),
          }),
        );
      }
      expect(yield* record.pipe(Effect.flip)).toMatchObject({ reason: "busy" });
      for (const id of [targetId, directId])
        expect((yield* store.getThread(id)).worktreeCleanupState).toBeUndefined();
    }).pipe(Effect.provide(layer())),
  );

  it.effect.each([
    "live moved parent with native child",
    "live moved parent with app-owned child",
    "deleted parent with native child",
  ] as const)("locks and checks an intermediate parent outside the checkout (%s)", (scenario) => {
    const state: TaskFoldersTestState = { workspaceRoot, thread: null };
    return Effect.gen(function* () {
      const { cwd, worktreePath, fs, path, git } = yield* checkout(state);
      const { cleanup, record, store, now } = yield* seed(
        { chiefOfStaffScope: "project" },
        { worktreePath, launchedByThreadId: threadId },
      );
      const middleId = ThreadId.make("thread:middle-outside");
      const movedPath = path.join(path.dirname(worktreePath), "elsewhere");
      const isDeletedParent = scenario === "deleted parent with native child";
      const isNativeChild = scenario !== "live moved parent with app-owned child";
      yield* bind(
        middleId,
        {
          branch: "other-branch",
          worktreePath: isDeletedParent ? worktreePath : movedPath,
          lineage: subagentOf(targetId),
          ...(isDeletedParent ? { deletedAt: now } : {}),
        },
        { threadId: targetId },
      );
      yield* share(
        nestedId,
        middleId,
        worktreePath,
        isNativeChild ? { creationSource: "provider" } : {},
        isNativeChild
          ? { origin: "provider_native", status: "idle", result: null, completedAt: null }
          : {},
      );
      if (scenario === "live moved parent with native child") {
        expect(yield* record.pipe(Effect.flip)).toMatchObject({
          reason: "busy",
          cause: expect.stringContaining("parent session may still be active"),
        });
        const result = yield* cleanup();
        expect(result.checkouts).toEqual([
          {
            path: worktreePath,
            status: "kept",
            reason: expect.stringContaining("parent session may still be active"),
          },
        ]);
        expect(yield* fs.exists(worktreePath)).toBe(true);
        expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
      } else {
        const removed = { path: worktreePath, status: "removed" };
        expect(yield* cleanup()).toEqual({ checkouts: [removed], branches: [removed] });
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect(yield* git.listLocalBranchNames(cwd)).not.toContain(branch);
        expect((yield* store.getThread(nestedId)).worktreeCleanupState?.status).toBe("completed");
      }
    }).pipe(Effect.ensuring(Effect.sync(() => vi.restoreAllMocks())), Effect.provide(layer(state)));
  });

  it.effect("allows deleting a retired sharer while the target fence is still pending", () =>
    Effect.gen(function* () {
      const { record, store } = yield* seed(
        { chiefOfStaffScope: "project" },
        { launchedByThreadId: threadId },
      );
      yield* share(directId, targetId, root);
      yield* record;
      expect((yield* store.getThread(targetId)).worktreeCleanupState?.status).toBe("pending");
      expect((yield* store.getThread(directId)).worktreeCleanupState?.status).toBe("completed");
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:pending-sharer"),
        threadId: directId,
      });
      expect((yield* store.getThread(directId)).deletedAt).not.toBeNull();
      expect((yield* store.getThread(targetId)).worktreeCleanupState?.status).toBe("pending");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("stops before a removal when a subagent joins the checkout after the fence", () => {
    const state: TaskFoldersTestState = { workspaceRoot, thread: null };
    return Effect.gen(function* () {
      const { cwd, worktreePath, fs, git } = yield* checkout(state);
      const { cleanup, store } = yield* seed(
        { chiefOfStaffScope: "project" },
        { worktreePath, launchedByThreadId: threadId },
      );
      yield* share(directId, targetId, worktreePath);
      let joined = false;
      const result = yield* cleanup(
        makeCheck(scope).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if (joined || (yield* store.getThread(directId)).worktreeCleanupState === undefined)
                return;
              joined = true;
              yield* share(nestedId, directId, worktreePath);
            }).pipe(Effect.provideService(ProjectionStoreV2, store), Effect.orDie),
          ),
        ),
      );
      expect(joined).toBe(true);
      expect(result.reconciliationPending).toBe(true);
      expect(result.reconciliationReason).toContain(`${nestedId} shares this worktree`);
      expect(yield* fs.exists(worktreePath)).toBe(true);
      // The next call proves the late subagent idle, retires it too, and finishes the removal.
      const removed = { path: worktreePath, status: "removed" };
      expect(yield* cleanup()).toEqual({ checkouts: [removed], branches: [removed] });
      expect((yield* store.getThread(nestedId)).worktreeCleanupState?.status).toBe("completed");
      expect(yield* git.listLocalBranchNames(cwd)).not.toContain(branch);
    }).pipe(Effect.provide(layer(state)));
  });
});

it.effect("carries a process-quiescence kept reason verbatim", () => {
  const checkoutPath = "/managed/worktree";
  const childId = ThreadId.make("thread-worktree-quiescence-child");
  const harness = makeHarness({
    thread: { worktreePath: checkoutPath, branch: "feature" },
    cleanupChild: () => ({
      ...makeProjection({ branch: "feature", worktreePath: checkoutPath }),
      thread: {
        ...makeProjection({ branch: "feature", worktreePath: checkoutPath }).thread,
        id: childId,
        projectId,
        lineage: {
          parentThreadId: threadId,
          rootThreadId: threadId,
          relationshipToParent: "subagent",
        },
        forkedFrom: { type: "node", nodeId: NodeId.make("node:quiescence-child") },
      },
    }),
    taskFolders: {
      cleanupMerged: () =>
        Effect.succeed({
          checkouts: [
            {
              path: checkoutPath,
              status: "kept",
              reason: "A process or terminal is still in the workspace: pid 42 (bash)",
            },
          ],
          branches: [],
        }),
    },
  });
  return Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    const result = yield* service.cleanup(harness.scope, harness.check, { threadId: childId });
    expect(result.checkouts[0]).toEqual({
      path: checkoutPath,
      status: "kept",
      reason: "A process or terminal is still in the workspace: pid 42 (bash)",
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rechecks the caller before a removal when cleanup has no receipt key", () => {
  const childId = ThreadId.make("thread:unkeyed");
  const checkoutPath = "/managed/unkeyed";
  let refuse = () => {};
  const harness = makeHarness({
    cleanupChild: () =>
      makeChildProjection(childId, { worktreePath: checkoutPath, branch: "feature/unkeyed" }),
    taskFolders: {
      // The caller stops being a live orchestrating caller while the cleanup waits.
      cleanupMerged: (input) =>
        Effect.sync(() => refuse()).pipe(
          Effect.andThen(input.authorize),
          Effect.as({ checkouts: [{ path: checkoutPath, status: "removed" }], branches: [] }),
        ),
    },
  });
  refuse = harness.refuseCheck;
  return Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    const exit = yield* Effect.exit(
      service.cleanup(harness.scope, harness.check, { threadId: childId }),
    );
    expectTypedFailure(exit, { code: "operation_failed" });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rechecks authority after waiting on a receipt lock, before reading the receipt", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const childId = ThreadId.make("thread:lock-wait");
    const checkoutPath = "/managed/lock-wait";
    const harness = makeHarness({
      cleanupChild: () =>
        makeChildProjection(childId, { worktreePath: checkoutPath, branch: "feature/lock" }),
      taskFolders: {
        cleanupMerged: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as({ checkouts: [{ path: checkoutPath, status: "removed" }], branches: [] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const cleanup = () =>
        service.cleanup(harness.scope, harness.check, {
          threadId: childId,
          clientRequestId: "weekly",
        });
      const holder = yield* Effect.forkChild(cleanup());
      yield* Deferred.await(entered);
      const waiter = yield* Effect.forkChild(Effect.exit(cleanup()));
      yield* Effect.yieldNow;

      harness.downgradeCaller();
      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(holder)).toEqual({
        checkouts: [{ path: checkoutPath, status: "removed" }],
        branches: [],
      });
      // The holder stored a receipt for this key; reading it would have replayed that result.
      expectTypedFailure(yield* Fiber.join(waiter), { code: "capability_denied" });
    }).pipe(Effect.provide(harness.layer));
  }),
);

describe("hobotnica_worktree_cleanup_batch", () => {
  it.effect("cleans taskIds in input order and skips a shared child", () => {
    const worktreeA = "/managed/worktree-a";
    const worktreeB = "/managed/worktree-b";
    const taskA = NodeId.make("task:a");
    const taskB = NodeId.make("task:b");
    const taskC = NodeId.make("task:c");
    const childA = ThreadId.make("thread:child-a");
    const childB = ThreadId.make("thread:child-b");
    const childC = ThreadId.make("thread:child-c");
    const harness = makeHarness({
      subagents: [
        { id: taskA, childThreadId: childA, title: "Reviewer A" },
        { id: taskB, childThreadId: childB, title: "Reviewer B", seatIndex: 1 },
        { id: taskC, childThreadId: childC, title: null, seatIndex: 2 },
      ],
      cleanupChild: (id) => {
        if (id === childA)
          return makeChildProjection(childA, { worktreePath: worktreeA, branch: "feature/a" });
        if (id === childB)
          return makeChildProjection(childB, { worktreePath: worktreeB, branch: "feature/b" });
        return makeChildProjection(childC, { worktreePath: null, branch: null });
      },
      taskFolders: {
        cleanupMerged: (input) =>
          Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          }),
      },
    });
    return Effect.gen(function* () {
      const result = yield* runCleanupBatch(harness, { taskIds: [taskA, taskB, taskC] });
      expect(result.children).toEqual([
        {
          taskId: taskA,
          threadId: childA,
          label: "Reviewer A",
          status: "removed",
          result: { checkouts: [{ path: worktreeA, status: "removed" }], branches: [] },
        },
        {
          taskId: taskB,
          threadId: childB,
          seatIndex: 1,
          label: "Reviewer B",
          status: "removed",
          result: { checkouts: [{ path: worktreeB, status: "removed" }], branches: [] },
        },
        {
          taskId: taskC,
          threadId: childC,
          seatIndex: 2,
          status: "skipped",
          reason: "seatIndex 2 has no worktree (shared checkout).",
        },
      ]);
    });
  });

  it.effect("cuts a row's label to 96 UTF-8 bytes", () => {
    const task = NodeId.make("task:long-label");
    const child = ThreadId.make("thread:long-label");
    const harness = makeHarness({
      subagents: [{ id: task, childThreadId: child, title: "界".repeat(100) }],
      cleanupChild: () =>
        makeChildProjection(child, { worktreePath: "/managed/label", branch: "feature/label" }),
      taskFolders: { cleanupMerged: () => Effect.succeed({ checkouts: [], branches: [] }) },
    });
    return Effect.gen(function* () {
      const result = yield* runCleanupBatch(harness, { taskIds: [task] });
      expect(result.children[0]).toMatchObject({ label: `${"界".repeat(31)}…` });
    });
  });

  it.effect("renders seat references in shared-checkout skip reasons", () => {
    const labelled = NodeId.make("task:labelled");
    const unlabelled = NodeId.make("task:unlabelled");
    const titled = NodeId.make("task:titled");
    const bare = NodeId.make("task:7");
    const harness = makeHarness({
      subagents: [
        {
          id: labelled,
          childThreadId: ThreadId.make("thread:labelled"),
          title: "Reviewer 3",
          seatIndex: 2,
        },
        {
          id: unlabelled,
          childThreadId: ThreadId.make("thread:unlabelled"),
          title: null,
          seatIndex: 2,
        },
        { id: titled, childThreadId: ThreadId.make("thread:titled"), title: "Fix login" },
        { id: bare, childThreadId: ThreadId.make("thread:bare"), title: null },
      ],
      cleanupChild: (id) => makeChildProjection(id, { worktreePath: null, branch: null }),
    });
    return Effect.gen(function* () {
      const result = yield* runCleanupBatch(harness, {
        taskIds: [labelled, unlabelled, titled, bare],
      });
      expect(result.children.map(({ reason }) => reason)).toEqual([
        'seatIndex 2 "Reviewer 3" has no worktree (shared checkout).',
        "seatIndex 2 has no worktree (shared checkout).",
        '"Fix login" has no worktree (shared checkout).',
        "task task:7 has no worktree (shared checkout).",
      ]);
    });
  });

  it.effect("skips unknown task ids and tasks without a child thread", () => {
    const known = NodeId.make("task:known");
    const missing = NodeId.make("task:missing");
    const harness = makeHarness({
      subagents: [{ id: known, childThreadId: null, title: null }],
      cleanupChild: (id) => makeChildProjection(id, { worktreePath: null, branch: null }),
    });
    return Effect.gen(function* () {
      const result = yield* runCleanupBatch(harness, { taskIds: [missing, known] });
      expect(result.children).toEqual([
        {
          taskId: missing,
          threadId: null,
          status: "skipped",
          reason: `No task ${missing} on this thread.`,
        },
        { taskId: known, threadId: null, status: "skipped", reason: "No child thread yet." },
      ]);
    });
  });

  it.effect(
    "resolves a wave in seat order, omitting unlaunched members, via id or delegate_wave key",
    () => {
      const task1 = NodeId.make("task:wave-1");
      const task2 = NodeId.make("task:wave-2");
      const task3 = NodeId.make("task:wave-3");
      const child1 = ThreadId.make("thread:wave-child-1");
      const child2 = ThreadId.make("thread:wave-child-2");
      const worktree1 = "/managed/wave-1";
      const worktree2 = "/managed/wave-2";
      const harness = makeHarness({
        wave: {
          waveId: "wave:canonical",
          members: [
            {
              seat_index: 0,
              task_id: task1,
              thread_id: child1,
              label: "Reviewer 1",
              status: "completed",
            },
            { seat_index: 1, task_id: task2, thread_id: child2, label: null, status: "completed" },
            {
              seat_index: 2,
              task_id: task3,
              thread_id: null,
              label: "Unlaunched",
              status: "queued",
            },
          ],
        },
        waveKey: "delegate-wave-key",
        cleanupChild: (id) => {
          if (id === child1)
            return makeChildProjection(child1, { worktreePath: worktree1, branch: "feature/w1" });
          if (id === child2)
            return makeChildProjection(child2, { worktreePath: worktree2, branch: "feature/w2" });
          throw new Error(`unexpected child ${id}`);
        },
        taskFolders: {
          cleanupMerged: (input) =>
            Effect.succeed({
              checkouts: [{ path: input.worktreePath, status: "removed" }],
              branches: [],
            }),
        },
      });
      return Effect.gen(function* () {
        const byId = yield* runCleanupBatch(harness, { waveId: "wave:canonical" });
        expect(byId.children).toEqual([
          {
            taskId: task1,
            threadId: child1,
            seatIndex: 0,
            label: "Reviewer 1",
            status: "removed",
            result: { checkouts: [{ path: worktree1, status: "removed" }], branches: [] },
          },
          {
            taskId: task2,
            threadId: child2,
            seatIndex: 1,
            status: "removed",
            result: { checkouts: [{ path: worktree2, status: "removed" }], branches: [] },
          },
        ]);
        const byKey = yield* runCleanupBatch(harness, { waveId: "delegate-wave-key" });
        expect(byKey.children).toEqual(byId.children);
      });
    },
  );

  it.effect(
    "resolves every wave before cleanup and visits each child once in first seat order",
    () => {
      const first = ThreadId.make("thread:first");
      const second = ThreadId.make("thread:second");
      const removed: string[] = [];
      const member = (thread_id: ThreadId, task: string, seat_index: number) => ({
        thread_id,
        task_id: NodeId.make(task),
        seat_index,
        label: null,
        status: "completed",
      });
      const harness = makeHarness({
        waves: [
          { waveId: "a", members: [member(first, "task:first", 0)] },
          {
            waveId: "b",
            members: [member(second, "task:second", 0), member(first, "task:again", 1)],
          },
        ],
        cleanupChild: (id) =>
          makeChildProjection(id, { worktreePath: `/managed/${id}`, branch: "feature" }),
        taskFolders: {
          cleanupMerged: (input) =>
            Effect.sync(() => {
              removed.push(input.worktreePath);
              return {
                checkouts: [{ path: input.worktreePath, status: "removed" as const }],
                branches: [],
              };
            }),
        },
      });
      return Effect.gen(function* () {
        const failed = yield* Effect.exit(runCleanupBatch(harness, { waveIds: ["a", "missing"] }));
        expectTypedFailure(failed, {
          code: "invalid_request",
          message: "No wave with id or clientRequestId missing on this thread.",
        });
        expect(removed).toEqual([]);
        const result = yield* runCleanupBatch(harness, { waveIds: ["a", "b", "a"] });
        expect(result.children.map((row) => row.taskId)).toEqual(["task:first", "task:second"]);
        expect(removed).toEqual([`/managed/${first}`, `/managed/${second}`]);
      });
    },
  );

  it.effect("fails a wave lookup that matches neither the id nor the delegate_wave key", () => {
    const harness = makeHarness({
      wave: { waveId: "wave:canonical", members: [] },
      waveKey: "delegate-wave-key",
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runCleanupBatch(harness, { waveId: "wave:missing" }));
      expectTypedFailure(exit, {
        code: "invalid_request",
        message: "No wave with id or clientRequestId wave:missing on this thread.",
      });
    });
  });

  it.effect("counts a kept branch as a blocker only when branch deletion was requested", () =>
    Effect.gen(function* () {
      const task = NodeId.make("task:branch");
      const child = ThreadId.make("thread:branch");
      const path = "/managed/branch";
      const result = {
        checkouts: [{ path, status: "already_removed" as const }],
        branches: [{ path, status: "kept" as const, reason: "Branch deletion was not requested." }],
      };
      const withBranch = makeHarness({
        subagents: [{ id: task, childThreadId: child }],
        cleanupChild: () =>
          makeChildProjection(child, { worktreePath: path, branch: "feature/branch" }),
        taskFolders: { cleanupMerged: () => Effect.succeed(result) },
      });
      const first = yield* runCleanupBatch(withBranch, { taskIds: [task], deleteBranch: true });
      expect(first.children[0]).toMatchObject({
        status: "kept",
        reason: "Branch deletion was not requested.",
      });
      const withoutBranch = makeHarness({
        subagents: [{ id: task, childThreadId: child }],
        cleanupChild: () =>
          makeChildProjection(child, { worktreePath: path, branch: "feature/branch" }),
        taskFolders: { cleanupMerged: () => Effect.succeed(result) },
      });
      const second = yield* runCleanupBatch(withoutBranch, { taskIds: [task] });
      expect(second.children[0]).toMatchObject({ status: "already_removed" });
    }),
  );

  it.effect("keeps a child when one checkout is kept, using that checkout's reason", () =>
    Effect.gen(function* () {
      const task = NodeId.make("task:kept-checkout");
      const child = ThreadId.make("thread:kept-checkout");
      const path = "/managed/kept-checkout";
      const harness = makeHarness({
        subagents: [{ id: task, childThreadId: child }],
        cleanupChild: () => makeChildProjection(child, { worktreePath: path, branch: "feature/k" }),
        taskFolders: {
          cleanupMerged: () =>
            Effect.succeed({
              checkouts: [
                { path, status: "removed" },
                { path, status: "kept", reason: "The checkout has working tree changes." },
              ],
              branches: [],
            }),
        },
      });
      const result = yield* runCleanupBatch(harness, { taskIds: [task] });
      expect(result.children[0]).toMatchObject({
        status: "kept",
        reason: "The checkout has working tree changes.",
      });
    }),
  );

  it.effect("keeps a child with its reconciliation reason when reconciliation is pending", () =>
    Effect.gen(function* () {
      const task = NodeId.make("task:reconcile");
      const child = ThreadId.make("thread:reconcile");
      const path = "/managed/reconcile";
      const harness = makeHarness({
        subagents: [{ id: task, childThreadId: child }],
        cleanupChild: () => makeChildProjection(child, { worktreePath: path, branch: "feature/r" }),
        taskFolders: {
          cleanupMerged: () =>
            Effect.succeed({
              checkouts: [{ path, status: "removed" }],
              branches: [],
              reconciliationPending: true,
              reconciliationReason: "Receipt update failed.",
            }),
        },
      });
      const result = yield* runCleanupBatch(harness, { taskIds: [task] });
      expect(result.children[0]).toMatchObject({
        status: "kept",
        reason: "Receipt update failed.",
      });
    }),
  );

  it.effect("keeps the batch going when one child's cleanup defects", () => {
    const good = NodeId.make("task:good");
    const bad = NodeId.make("task:bad");
    const childGood = ThreadId.make("thread:good");
    const childBad = ThreadId.make("thread:bad");
    const harness = makeHarness({
      subagents: [
        { id: bad, childThreadId: childBad },
        { id: good, childThreadId: childGood },
      ],
      cleanupChild: (id) =>
        id === childGood
          ? makeChildProjection(childGood, {
              worktreePath: "/managed/good",
              branch: "feature/good",
            })
          : makeChildProjection(childBad, { worktreePath: "/managed/bad", branch: "feature/bad" }),
      taskFolders: {
        cleanupMerged: (input) =>
          input.threadId === childBad
            ? Effect.die(new Error("boom"))
            : Effect.succeed({
                checkouts: [{ path: input.worktreePath, status: "removed" }],
                branches: [],
              }),
      },
    });
    return Effect.gen(function* () {
      const result = yield* runCleanupBatch(harness, { taskIds: [bad, good] });
      expect(result.children[0]).toMatchObject({
        taskId: bad,
        threadId: childBad,
        status: "failed",
        failure: {
          code: "operation_failed",
          message: "Unexpected failure while cleaning up: boom",
        },
      });
      expect(result.children[1]).toMatchObject({ taskId: good, status: "removed" });
    });
  });

  it.effect(
    "replays a batch by derived key, re-running only the child whose receipt was not stored",
    () => {
      const taskA = NodeId.make("task:replay-a");
      const taskB = NodeId.make("task:replay-b");
      const childA = ThreadId.make("thread:replay-a");
      const childB = ThreadId.make("thread:replay-b");
      const calls: string[] = [];
      let aRuns = 0;
      const harness = makeHarness({
        subagents: [
          { id: taskA, childThreadId: childA },
          { id: taskB, childThreadId: childB },
        ],
        cleanupChild: (id) =>
          id === childA
            ? makeChildProjection(childA, { worktreePath: "/managed/a", branch: "feature/a" })
            : makeChildProjection(childB, { worktreePath: "/managed/b", branch: "feature/b" }),
        taskFolders: {
          cleanupMerged: (input) => {
            calls.push(input.threadId);
            if (input.threadId === childA && aRuns === 0) {
              aRuns += 1;
              return Effect.succeed({
                checkouts: [{ path: input.worktreePath, status: "removed" }],
                branches: [],
                reconciliationPending: true,
                reconciliationReason: "Receipt update failed.",
              });
            }
            return Effect.succeed({
              checkouts: [{ path: input.worktreePath, status: "removed" }],
              branches: [],
            });
          },
        },
      });
      return Effect.gen(function* () {
        const service = yield* WorktreeMcpService.WorktreeMcpService;
        const first = yield* service.cleanupBatch(harness.scope, harness.check, {
          taskIds: [taskA, taskB],
          clientRequestId: "req",
        });
        expect(first.children[0]).toMatchObject({
          taskId: taskA,
          status: "kept",
          reason: "Receipt update failed.",
        });
        expect(first.children[1]).toMatchObject({ taskId: taskB, status: "removed" });
        calls.length = 0;
        const second = yield* service.cleanupBatch(harness.scope, harness.check, {
          taskIds: [taskA, taskB],
          clientRequestId: "req",
        });
        expect(second.children[0]).toMatchObject({ taskId: taskA, status: "removed" });
        expect(second.children[1]).toMatchObject({ taskId: taskB, status: "removed" });
        expect(calls).toEqual([childA]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("replays a kept child under the same key and re-runs it under a new key", () => {
    const task = NodeId.make("task:kept-replay");
    const child = ThreadId.make("thread:kept-replay");
    const calls: string[] = [];
    const harness = makeHarness({
      subagents: [{ id: task, childThreadId: child }],
      cleanupChild: () =>
        makeChildProjection(child, { worktreePath: "/managed/kept", branch: "feature/kept" }),
      taskFolders: {
        cleanupMerged: (input) => {
          calls.push(input.threadId);
          return Effect.succeed({
            checkouts: [
              {
                path: input.worktreePath,
                status: "kept",
                reason: "A process or terminal is still in the workspace: pid 42 (bash).",
              },
            ],
            branches: [],
          });
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const first = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [task],
        clientRequestId: "req-kept",
      });
      expect(first.children[0]).toMatchObject({
        status: "kept",
        reason: "A process or terminal is still in the workspace: pid 42 (bash).",
      });
      calls.length = 0;
      const replay = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [task],
        clientRequestId: "req-kept",
      });
      expect(replay.children[0]).toMatchObject({ status: "kept" });
      expect(calls).toEqual([]);
      const again = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [task],
        clientRequestId: "req-kept-2",
      });
      expect(again.children[0]).toMatchObject({ status: "kept" });
      expect(calls).toEqual([child]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("rechecks authority before each child's receipt", () => {
    const taskA = NodeId.make("task:auth-a");
    const taskB = NodeId.make("task:auth-b");
    const childA = ThreadId.make("thread:auth-a");
    const childB = ThreadId.make("thread:auth-b");
    let downgrade = () => {};
    const harness = makeHarness({
      subagents: [
        { id: taskA, childThreadId: childA },
        { id: taskB, childThreadId: childB },
      ],
      cleanupChild: (id) =>
        id === childA
          ? makeChildProjection(childA, { worktreePath: "/managed/a", branch: "feature/a" })
          : makeChildProjection(childB, { worktreePath: "/managed/b", branch: "feature/b" }),
      taskFolders: {
        cleanupMerged: (input) => {
          if (input.threadId === childA) downgrade();
          return Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          });
        },
      },
    });
    downgrade = harness.downgradeCaller;
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const sql = yield* SqlClient.SqlClient;
      const result = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [taskA, taskB],
        clientRequestId: "req-auth",
      });
      expect(result.children[0]).toMatchObject({ taskId: taskA, status: "removed" });
      expect(result.children[1]).toMatchObject({
        taskId: taskB,
        status: "failed",
        failure: { code: "capability_denied" },
      });
      const rows = yield* sql<{ client_request_id: string }>`
        SELECT client_request_id FROM worktree_cleanup_requests WHERE target_thread_id = ${childB}
      `;
      expect(rows).toEqual([]);
      const firstRows = yield* sql<{ client_request_id: string }>`
        SELECT client_request_id FROM worktree_cleanup_requests WHERE target_thread_id = ${childA}
      `;
      expect(firstRows).toEqual([{ client_request_id: ` req-auth|${childA}` }]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("fails a batch child without a receipt once the handler's check refuses", () => {
    const taskA = NodeId.make("task:check-a");
    const taskB = NodeId.make("task:check-b");
    const childA = ThreadId.make("thread:check-a");
    const childB = ThreadId.make("thread:check-b");
    let refuse = () => {};
    const harness = makeHarness({
      subagents: [
        { id: taskA, childThreadId: childA },
        { id: taskB, childThreadId: childB },
      ],
      cleanupChild: (id) =>
        id === childA
          ? makeChildProjection(childA, { worktreePath: "/managed/a", branch: "feature/a" })
          : makeChildProjection(childB, { worktreePath: "/managed/b", branch: "feature/b" }),
      taskFolders: {
        cleanupMerged: (input) => {
          // The caller keeps Full access here: only the check the handler passed in refuses.
          if (input.threadId === childA) refuse();
          return Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          });
        },
      },
    });
    refuse = harness.refuseCheck;
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const sql = yield* SqlClient.SqlClient;
      const result = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [taskA, taskB],
        clientRequestId: "req-check",
      });
      expect(result.children[0]).toMatchObject({ taskId: taskA, status: "removed" });
      expect(result.children[1]).toMatchObject({
        taskId: taskB,
        status: "failed",
        failure: { code: "capability_denied" },
      });
      const rows = yield* sql<{ client_request_id: string }>`
        SELECT client_request_id FROM worktree_cleanup_requests WHERE target_thread_id = ${childB}
      `;
      expect(rows).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps batch receipts apart from single-child ids of the old derived form", () => {
    const taskA = NodeId.make("task:keys-a");
    const taskB = NodeId.make("task:keys-b");
    const childA = ThreadId.make("thread:c1");
    const childB = ThreadId.make("thread:c2");
    const calls: string[] = [];
    const harness = makeHarness({
      subagents: [
        { id: taskA, childThreadId: childA },
        { id: taskB, childThreadId: childB },
      ],
      cleanupChild: (id) =>
        id === childA
          ? makeChildProjection(childA, { worktreePath: "/managed/c1", branch: "feature/c1" })
          : makeChildProjection(childB, { worktreePath: "/managed/c2", branch: "feature/c2" }),
      taskFolders: {
        cleanupMerged: (input) => {
          calls.push(input.threadId);
          return Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          });
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const sql = yield* SqlClient.SqlClient;
      // A single child may use the old derived form as its own id, for that child or another one.
      yield* service.cleanup(harness.scope, harness.check, {
        threadId: childB,
        clientRequestId: `weekly|${childA}`,
      });
      yield* service.cleanup(harness.scope, harness.check, {
        threadId: childB,
        clientRequestId: `weekly|${childB}`,
      });
      calls.length = 0;
      const batch = () =>
        service.cleanupBatch(harness.scope, harness.check, {
          taskIds: [taskA, taskB],
          clientRequestId: "weekly",
        });
      const first = yield* batch();
      expect(first.children.map(({ status }) => status)).toEqual(["removed", "removed"]);
      expect(calls).toEqual([childA, childB]);
      const replay = yield* batch();
      expect(replay.children.map(({ result }) => result)).toEqual(
        first.children.map(({ result }) => result),
      );
      expect(calls).toEqual([childA, childB]);
      const rows = yield* sql<{ client_request_id: string; target_thread_id: string }>`
        SELECT client_request_id, target_thread_id FROM worktree_cleanup_requests
        ORDER BY client_request_id
      `;
      expect(rows).toEqual([
        { client_request_id: ` weekly|${childA}`, target_thread_id: childA },
        { client_request_id: ` weekly|${childB}`, target_thread_id: childB },
        { client_request_id: `weekly|${childA}`, target_thread_id: childB },
        { client_request_id: `weekly|${childB}`, target_thread_id: childB },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("rejects a batch from a subagent caller before any child runs", () => {
    const task = NodeId.make("task:subagent-caller");
    const child = ThreadId.make("thread:subagent-caller");
    let cleaned = false;
    const harness = makeHarness({
      subagents: [{ id: task, childThreadId: child }],
      cleanupChild: () =>
        makeChildProjection(child, { worktreePath: "/managed/child", branch: "feature/child" }),
      taskFolders: {
        cleanupMerged: () => {
          cleaned = true;
          return Effect.succeed({ checkouts: [], branches: [] });
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const scope = makeScope(new Set(["worktree"]));
      const error = yield* service
        .cleanupBatch({ ...scope, thread: { ...scope.thread!, subagent: true } }, harness.check, {
          taskIds: [task],
        })
        .pipe(Effect.flip);
      expect(error.code).toBe("capability_denied");
      expect(cleaned).toBe(false);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports a deleted child as failed, not skipped", () => {
    const task = NodeId.make("task:deleted");
    const child = ThreadId.make("thread:deleted");
    const harness = makeHarness({
      subagents: [{ id: task, childThreadId: child }],
      cleanupChild: () =>
        makeChildProjection(child, {
          worktreePath: "/managed/deleted",
          branch: "feature/deleted",
          deletedAt: "2026-01-02T00:00:00.000Z",
        }),
      taskFolders: { cleanupMerged: () => Effect.succeed({ checkouts: [], branches: [] }) },
    });
    return Effect.gen(function* () {
      const result = yield* runCleanupBatch(harness, { taskIds: [task] });
      expect(result.children[0]).toMatchObject({
        taskId: task,
        threadId: child,
        status: "failed",
        failure: { code: "invalid_request", message: "Choose an app-owned child with a worktree." },
      });
    });
  });

  it.effect("replays a stored receipt for a child deleted since", () => {
    const task = NodeId.make("task:deleted-replay");
    const child = ThreadId.make("thread:deleted-replay");
    let deleted = false;
    let calls = 0;
    const harness = makeHarness({
      subagents: [{ id: task, childThreadId: child }],
      cleanupChild: () =>
        makeChildProjection(child, {
          worktreePath: "/managed/deleted-replay",
          branch: "feature/deleted-replay",
          ...(deleted ? { deletedAt: "2026-01-02T00:00:00.000Z" } : {}),
        }),
      taskFolders: {
        cleanupMerged: (input) => {
          calls += 1;
          return Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          });
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const first = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [task],
        clientRequestId: "req-del",
      });
      expect(first.children[0]).toMatchObject({ status: "removed" });
      calls = 0;
      deleted = true;
      const replay = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [task],
        clientRequestId: "req-del",
      });
      expect(replay.children[0]).toMatchObject({ status: "removed" });
      expect(replay.children[0]!.result).toEqual(first.children[0]!.result);
      expect(calls).toBe(0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("resolves both batch selectors with the caller's thread id", () => {
    const task = NodeId.make("task:lookup");
    const child = ThreadId.make("thread:lookup");
    const harness = makeHarness({
      subagents: [{ id: task, childThreadId: child }],
      wave: { waveId: "wave:lookup", members: [] },
      cleanupChild: () =>
        makeChildProjection(child, { worktreePath: "/managed/lookup", branch: "feature/lookup" }),
      taskFolders: {
        cleanupMerged: (input) =>
          Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          }),
      },
    });
    return Effect.gen(function* () {
      yield* runCleanupBatch(harness, { taskIds: [task] });
      yield* runCleanupBatch(harness, { waveId: "wave:lookup" });
      expect(harness.lookupIds).toEqual([threadId, threadId]);
      // The task read asks for exactly the requested ids, never every task of the caller.
      expect(harness.lookupFilters).toEqual([[task]]);
    });
  });

  it.effect("refuses a batch whose deleteBranch differs from a stored receipt", () => {
    const task = NodeId.make("task:branch-mismatch");
    const child = ThreadId.make("thread:branch-mismatch");
    const harness = makeHarness({
      subagents: [{ id: task, childThreadId: child }],
      cleanupChild: () =>
        makeChildProjection(child, {
          worktreePath: "/managed/mismatch",
          branch: "feature/mismatch",
        }),
      taskFolders: {
        cleanupMerged: (input) =>
          Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          }),
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const first = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [task],
        clientRequestId: "req-mismatch",
      });
      expect(first.children[0]).toMatchObject({ status: "removed" });
      const second = yield* service.cleanupBatch(harness.scope, harness.check, {
        taskIds: [task],
        clientRequestId: "req-mismatch",
        deleteBranch: true,
      });
      expect(second.children[0]).toMatchObject({
        status: "failed",
        failure: {
          code: "invalid_request",
          message: "This clientRequestId already binds a different cleanup request.",
        },
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("fails a wave batch before any child runs when the wave lookup fails", () => {
    let cleaned = false;
    const harness = makeHarness({
      waveReadFails: true,
      taskFolders: {
        cleanupMerged: () => {
          cleaned = true;
          return Effect.succeed({ checkouts: [], branches: [] });
        },
      },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runCleanupBatch(harness, { waveId: "wave:fail" }));
      expectTypedFailure(exit, {
        code: "operation_failed",
        message: expect.stringContaining("Unable to read wave"),
      });
      expect(cleaned).toBe(false);
    });
  });

  it.effect("fails a taskIds batch before any child runs when the task lookup fails", () => {
    let cleaned = false;
    const harness = makeHarness({
      tasksReadFails: true,
      subagents: [{ id: NodeId.make("task:fail"), childThreadId: ThreadId.make("thread:fail") }],
      taskFolders: {
        cleanupMerged: () => {
          cleaned = true;
          return Effect.succeed({ checkouts: [], branches: [] });
        },
      },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        runCleanupBatch(harness, { taskIds: [NodeId.make("task:fail")] }),
      );
      expectTypedFailure(exit, {
        code: "operation_failed",
        message: expect.stringContaining("Unable to read tasks"),
      });
      expect(cleaned).toBe(false);
    });
  });

  it.effect("includes a member launched since a replay and replays the earlier ones", () => {
    const taskA = NodeId.make("task:new-a");
    const taskB = NodeId.make("task:new-b");
    const taskC = NodeId.make("task:new-c");
    const childA = ThreadId.make("thread:new-a");
    const childB = ThreadId.make("thread:new-b");
    const childC = ThreadId.make("thread:new-c");
    const members = [
      {
        seat_index: 0,
        task_id: taskA,
        thread_id: childA,
        label: "Reviewer 1",
        status: "completed",
      },
      {
        seat_index: 1,
        task_id: taskB,
        thread_id: childB,
        label: "Reviewer 2",
        status: "completed",
      },
    ];
    const calls: string[] = [];
    const harness = makeHarness({
      wave: { waveId: "wave:new", members },
      cleanupChild: (id) => {
        if (id === childA)
          return makeChildProjection(childA, { worktreePath: "/managed/a", branch: "feature/a" });
        if (id === childB)
          return makeChildProjection(childB, { worktreePath: "/managed/b", branch: "feature/b" });
        return makeChildProjection(childC, { worktreePath: "/managed/c", branch: "feature/c" });
      },
      taskFolders: {
        cleanupMerged: (input) => {
          calls.push(input.threadId);
          return Effect.succeed({
            checkouts: [{ path: input.worktreePath, status: "removed" }],
            branches: [],
          });
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const first = yield* service.cleanupBatch(harness.scope, harness.check, {
        waveId: "wave:new",
        clientRequestId: "req-new",
      });
      expect(first.children.map(({ taskId }) => taskId)).toEqual([taskA, taskB]);
      calls.length = 0;
      members.push({
        seat_index: 2,
        task_id: taskC,
        thread_id: childC,
        label: "Reviewer 3",
        status: "completed",
      });
      const second = yield* service.cleanupBatch(harness.scope, harness.check, {
        waveId: "wave:new",
        clientRequestId: "req-new",
      });
      expect(second.children.map(({ taskId }) => taskId)).toEqual([taskA, taskB, taskC]);
      expect(second.children[2]).toMatchObject({ taskId: taskC, status: "removed" });
      expect(calls).toEqual([childC]);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.live.each(["fresh", "same", "new"] as const)(
  "replays terminal cleanup receipts for a real Git worktree (%s request)",
  (retry) => {
    const state: TaskFoldersTestState = {
      workspaceRoot: "/unset",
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
          service.cleanup(harness.scope, harness.check, {
            threadId: childId,
            clientRequestId,
            deleteBranch,
          });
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
            .cleanup(harness.scope, harness.check, { threadId, clientRequestId: "req-1" })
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
          Layer.provideMerge(configTest("t3-cleanup-receipt-")),
          Layer.provideMerge(layerNodePlatform),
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
      });
      const childId = ThreadId.make("receipt-fail-child");
      state.thread = { worktreePath, branch: "merged" };
      const sqlLayer = SqliteTestkit.layerMemory.pipe(Layer.orDie);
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
      const check = makeCheck(scope);
      const services = Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          hasReceipt: () => Effect.succeed(false),
          hasAcceptedReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(childProjection()),
          getThreadShell: () => Effect.succeed(makeProjection({}).thread as never),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        ServerSettings.layerTest(),
        mockGit({}),
        Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
          isActive: () => Effect.succeed(false),
        }),
        Layer.succeed(TaskFolders.TaskFolders, folders),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
        NodeServices.layer,
        NodeCrypto.layer,
        sqlLayer,
      );
      const layer = WorktreeMcpService.layer.pipe(
        Layer.provide(services),
        Layer.provideMerge(services),
        Layer.provideMerge(sqlLayer),
        Layer.provideMerge(Layer.succeed(McpInvocationContext.McpInvocationContext, scope)),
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
          .cleanup(scope, check, { threadId: childId, clientRequestId: "req-fail" })
          .pipe(Effect.flip);
        expect(error.code).toBe("operation_failed");
        expect(error.message).toContain("Unable to save cleanup receipt");
        expect(yield* fs.exists(worktreePath)).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        layerTaskFoldersWithGit(state).pipe(
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(configTest("t3-cleanup-receipt-fail-")),
          Layer.provideMerge(layerNodePlatform),
        ),
      ),
    );
  },
);

it.effect("cleanupBatch deduplicates duplicate taskIds and tasks sharing one childThreadId", () => {
  const taskA = NodeId.make("task:dup-a");
  const taskB = NodeId.make("task:dup-b");
  const sharedChild = ThreadId.make("thread:shared-child");
  const harness = makeHarness({
    subagents: [
      { id: taskA, childThreadId: sharedChild },
      { id: taskB, childThreadId: sharedChild },
    ],
    cleanupChild: () => makeChildProjection(sharedChild, { worktreePath: null, branch: null }),
  });
  return Effect.gen(function* () {
    const result = yield* runCleanupBatch(harness, {
      taskIds: [taskA, taskA, taskB],
    });
    expect(result.children).toHaveLength(1);
    expect(result.children[0]?.taskId).toBe(taskA);
  }).pipe(Effect.provide(harness.layer));
});
