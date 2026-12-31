import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import {
  CommandId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type RunId,
  type ServerSettings as ServerSettingsSnapshot,
  type TaskFolderError,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { isTemporaryWorktreeBranch } from "@hobotnica/shared/git";

import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isGitRepository } from "./RunScope.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as Orchestrator from "./Orchestrator.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { selectQuotaFailoverCandidates } from "./QuotaRoutingService.ts";
import { providerRuntimeMode } from "./RuntimePolicy.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  failureDetail,
  makeWorkspaceProvisioner,
  ThreadLaunchBaseRefError,
  ThreadLaunchBranchConflictError,
  ThreadLaunchBranchExistsError,
  ThreadLaunchError,
  ThreadLaunchNotRepositoryError,
  type PreparationInput,
  type ThreadLaunchInitialMessage,
  type ThreadLaunchInput as ProvisionedLaunchInput,
  type ThreadLaunchPreparationInput,
  type ThreadLaunchResult,
  type ThreadLaunchWorkspaceStrategy,
} from "./workspaceProvisioning.ts";

export {
  ThreadLaunchBaseRefError,
  ThreadLaunchBranchConflictError,
  ThreadLaunchBranchExistsError,
  ThreadLaunchError,
  ThreadLaunchNotRepositoryError,
  type ThreadLaunchInitialMessage,
  type ThreadLaunchPreparationInput,
  type ThreadLaunchResult,
  type ThreadLaunchWorkspaceStrategy,
};

export interface ThreadLaunchInput extends ProvisionedLaunchInput {
  /** The Chief of Staff thread that asked for this launch. */
  readonly launchedByThreadId?: ThreadId;
}

export class ThreadLaunchService extends Context.Service<
  ThreadLaunchService,
  {
    readonly launch: (
      input: ThreadLaunchInput,
    ) => Effect.Effect<
      ThreadLaunchResult,
      ThreadLaunchError | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    readonly initialMessageWasAccepted: (
      input: ThreadLaunchInput,
    ) => Effect.Effect<boolean, ThreadLaunchError>;
    /** Check a new worktree's base ref and branch name before creation for early errors; launch otherwise accepts and reports these failures inside the thread. */
    readonly checkWorktreeBase: (
      input: Pick<ThreadLaunchInput, "projectId" | "workspaceStrategy"> & {
        /** Skips the check when this launch was already accepted, so its retry replays. */
        readonly commandId?: CommandId;
      },
    ) => Effect.Effect<
      void,
      | ThreadLaunchBaseRefError
      | ThreadLaunchBranchExistsError
      | ThreadLaunchBranchConflictError
      | ThreadLaunchNotRepositoryError
      | TaskFolderError
    >;
    readonly worktreesDirectory: TaskFolders.TaskFolders["Service"]["worktreesDirectory"];
    /** True only when the project's folder is known not to be a Git repository. */
    readonly isNonGitProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly retryPreparation: (
      input: ThreadLaunchPreparationInput & {
        readonly suppressedRosterIds?: ReadonlyArray<string> | undefined;
      },
    ) => Effect.Effect<
      Orchestrator.OrchestratorV2DispatchResult,
      | Orchestrator.OrchestratorV2Error
      | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    readonly prepareDurableRun: (
      input: ThreadLaunchPreparationInput,
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  }
>()("hobotnica/orchestration-v2/ThreadLaunchService") {}

function launchRunId(events: ReadonlyArray<OrchestrationV2StoredEvent>): RunId | null {
  const created = events.find(({ event }) => event.type === "run.created")?.event;
  return created?.type === "run.created" ? created.payload.id : null;
}

function creationIncludedMessage(
  sequence: number,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
): boolean {
  const created = events.find(({ event }) => event.type === "thread.created");
  // Compaction retains thread.created. A create without a message emits at most one more event for a native import.
  return created !== undefined && sequence > created.sequence + 1;
}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const cloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const setupScripts = yield* WorktreeSetupRunner.WorktreeSetupRunner;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectFiles = yield* ProjectFileLoader.ProjectFileLoader;
  const preparationScope = yield* Scope.make("sequential");
  const scheduledLaunches = yield* Ref.make<ReadonlySet<CommandId>>(new Set());
  yield* Effect.addFinalizer(() => Scope.close(preparationScope, Exit.void));

  const { launchBranch, mapError, withLaunchWorkspace, prepareInBackground } =
    makeWorkspaceProvisioner({
      projects,
      setupTracker,
      git,
      gitManager,
      setupScripts,
      providerRegistry,
      serverSettings,
      textGeneration,
      ids,
      threads,
      eventSink,
      taskFolders,
      projections,
      fileSystem,
      path,
      preparationScope,
    });

  // Who sent a run's message asked for the run; preparing it again asks for the same run.
  const askedByAgent = (
    thread: Pick<OrchestrationV2ThreadProjection["thread"], "createdBy">,
    message: OrchestrationV2ThreadProjection["messages"][number] | undefined,
  ): Pick<PreparationInput, "askedByAgent"> =>
    (message?.createdBy ?? thread.createdBy) === "agent"
      ? { askedByAgent: { threadId: message?.senderThreadId } }
      : {};

  const readReceipt = (
    input: ThreadLaunchInput,
    commandId: CommandId,
    operation: "read-receipt" | "dispatch-message",
  ) =>
    receipts
      .getByCommandId(commandId)
      .pipe(Effect.mapError(mapError(input, operation, input.threadId)));

  const initialMessageWasAccepted = Effect.fn("ThreadLaunchService.initialMessageWasAccepted")(
    function* (input: ThreadLaunchInput) {
      const receipt = Option.getOrUndefined(
        yield* readReceipt(input, input.commandId, "read-receipt"),
      );
      if (receipt?.status !== "accepted" || receipt.threadId !== input.threadId) return false;
      const commandType =
        input.reuseExistingThread === true ? "thread.metadata.update" : "thread.create";
      if (receipt.commandType !== commandType) return false;
      if (commandType === "thread.create") {
        const events = yield* eventSink
          .readByCommandId({ commandId: input.commandId })
          .pipe(
            Stream.runCollect,
            Effect.mapError(mapError(input, "read-receipt", input.threadId)),
          );
        if (
          launchRunId(events) !== null ||
          creationIncludedMessage(receipt.resultSequence, events)
        ) {
          return true;
        }
      }
      const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
      const messageReceipt = Option.getOrUndefined(
        yield* readReceipt(input, messageCommandId, "read-receipt"),
      );
      return (
        messageReceipt?.status === "accepted" &&
        messageReceipt.threadId === receipt.threadId &&
        messageReceipt.commandType === "message.dispatch"
      );
    },
  );

  const validateReusableThread = Effect.fn("ThreadLaunchService.validateReusableThread")(function* (
    input: ThreadLaunchInput,
    threadId: ThreadId,
  ) {
    const projection = yield* threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
    if (
      projection.thread.worktreeCleanupState !== undefined ||
      projection.thread.projectId !== input.projectId ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      (yield* threads
        .getMessageCount(threadId)
        .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))) > 0 ||
      projection.runs.length > 0
    ) {
      return yield* mapError(
        input,
        "update-thread",
        threadId,
      )("Only an empty active thread in the target project can change workspace during launch.");
    }
  });

  const checkWorktreeBase: ThreadLaunchService["Service"]["checkWorktreeBase"] = Effect.fn(
    "ThreadLaunchService.checkWorktreeBase",
  )(function* (input) {
    const strategy = input.workspaceStrategy;
    if (strategy.type !== "worktree") return;
    const commandId = input.commandId;
    const [isScratch, receipt, projectOption] = yield* Effect.all(
      [
        managedFolders.isScratchProject(input.projectId),
        commandId === undefined
          ? Effect.succeedNone
          : receipts.getByCommandId(commandId).pipe(Effect.orElseSucceed(() => Option.none())),
        projects.getById(input.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
      ],
      { concurrency: "unbounded" },
    );
    // launch() turns a Scratch worktree request into a root launch.
    if (isScratch) return;
    if (Option.isSome(receipt) && receipt.value.status === "accepted") return;
    const project = Option.getOrUndefined(projectOption);
    if (project === undefined) return;
    const cwd = project.workspaceRoot;
    const { baseRef, branch } = strategy;
    // Errors keep their order below: missing repository, then base ref, then branch exists or conflicts.
    const [repositoryRoot, hasBaseCommit, localBranches] = yield* Effect.all(
      [
        git.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => undefined)),
        // `:/text` is a commit search, which cannot be asked for a commit type.
        baseRef.startsWith(":")
          ? Effect.succeed(true)
          : // `git worktree add` reads `-` as the previous checkout.
            git
              .hasCommit({ cwd, refName: baseRef === "-" ? "@{-1}" : baseRef })
              .pipe(Effect.orElseSucceed(() => true)),
        branch !== undefined
          ? git
              .listLocalBranchNames(cwd)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          : Effect.succeed<ReadonlyArray<string>>([]),
      ],
      { concurrency: "unbounded" },
    );
    if (repositoryRoot === null)
      return yield* new ThreadLaunchNotRepositoryError({
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: cwd,
      });
    const baseResolves =
      hasBaseCommit ||
      (yield* Effect.gen(function* () {
        if (strategy.startFromOrigin === true) {
          const remote = yield* git.resolveWorktreeBaseRemote({ cwd, refName: baseRef });
          // The remote may have deleted the branch; ask it rather than trusting the name.
          if (
            remote !== null &&
            (yield* git.fetchWorktreeBaseCommit({ cwd, refName: baseRef, remote })) !== null
          )
            return true;
        }
        // git worktree add accepts remote-tracking branches; let Git decide when any matching ref exists.
        if (yield* git.hasRefNamed({ cwd, refName: baseRef })) return true;
        return !(yield* git.hasCommit({ cwd, refName: "HEAD" }));
      }).pipe(Effect.orElseSucceed(() => true)));
    if (!baseResolves)
      return yield* new ThreadLaunchBaseRefError({
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: project.workspaceRoot,
        baseRef,
      });
    if (branch === undefined) return;
    if (localBranches.includes(branch))
      return yield* new ThreadLaunchBranchExistsError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
      });
    // Provisioning flattens temporary names that collide, so only explicit names are refused.
    if (isTemporaryWorktreeBranch(branch)) return;
    const conflictingBranch = localBranches.find(
      (existing) => existing.startsWith(`${branch}/`) || branch.startsWith(`${existing}/`),
    );
    if (conflictingBranch !== undefined)
      return yield* new ThreadLaunchBranchConflictError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
        conflictingBranch,
      });
  });

  const isNonGitProject: ThreadLaunchService["Service"]["isNonGitProject"] = Effect.fn(
    "ThreadLaunchService.isNonGitProject",
  )(function* (projectId) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return false;
    // Unlike `git.repositoryRoot`, this fails on a repository Git cannot read, which is not "no repository".
    return yield* isGitRepository(project.value.workspaceRoot).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
      Effect.map((isRepository) => !isRepository),
      Effect.orElseSucceed(() => false),
    );
  });

  const failPreparedRun = (
    input: Pick<PreparationInput, "commandId">,
    threadId: ThreadId,
    runId: RunId | null,
    cause: unknown,
    retryPersistence = true,
  ) => {
    if (runId === null) {
      return Effect.logWarning("Thread workspace preparation failed", {
        commandId: input.commandId,
        threadId,
        cause,
      });
    }
    const persistFailure = threads.dispatch({
      type: "prepared-run.fail",
      commandId: CommandId.make(`${input.commandId}:fail`),
      threadId,
      runId,
      failure: makeProviderFailure({
        cause,
        message: failureDetail(cause),
        class: "validation_error",
        retryable: false,
      }),
    });
    const runIsPreparing = threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
      Effect.map((current) =>
        current.runs.some((run) => run.id === runId && run.status === "preparing"),
      ),
      // The read can fail in the same outage, which says nothing about the run.
      Effect.catchCause(() => Effect.succeed(true)),
    );
    return persistFailure.pipe(
      Effect.catchCause((persistCause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Failed to persist thread workspace preparation failure", {
            commandId: input.commandId,
            threadId,
            cause,
            persistCause,
          });
          if (
            !retryPersistence ||
            Cause.hasInterruptsOnly(persistCause) ||
            !(yield* runIsPreparing)
          )
            return;
          // A full disk rejects this write as well, and nothing else moves the run out of
          // "preparing", so it would hold the thread's queue until a restart. Retry until
          // storage recovers or the run settles another way.
          yield* persistFailure.pipe(
            // Storage failures can be defects; retry both failure channels.
            Effect.catchCauseIf(
              (retryCause) => !Cause.hasInterruptsOnly(retryCause),
              (retryCause) =>
                runIsPreparing.pipe(
                  Effect.flatMap((preparing) =>
                    preparing ? Effect.fail(retryCause) : Effect.void,
                  ),
                ),
            ),
            Effect.retry(
              Schedule.exponential("1 second").pipe(
                Schedule.modifyDelay(({ duration }) =>
                  Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                ),
              ),
            ),
            Effect.ignoreCause,
            // Callers reach this from finalizers; shutdown must still be able to stop it.
            Effect.interruptible,
          );
        }),
      ),
    );
  };

  const reservePreparation = (commandId: CommandId) =>
    Ref.modify(scheduledLaunches, (scheduled) => {
      if (scheduled.has(commandId)) return [false, scheduled] as const;
      const next = new Set(scheduled);
      next.add(commandId);
      return [true, next] as const;
    });

  const releasePreparation = (commandId: CommandId) =>
    Ref.update(scheduledLaunches, (scheduled) => {
      const next = new Set(scheduled);
      next.delete(commandId);
      return next;
    });

  const schedulePreparation = Effect.fn("ThreadLaunchService.schedulePreparation")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
    durable = false,
  ) {
    const preparation = Effect.gen(function* () {
      const prepare = Effect.acquireUseRelease(
        input.workspaceStrategy.type === "worktree"
          ? setupTracker.holdWorkspace(threadId)
          : Effect.succeed(Effect.void),
        (release) =>
          withLaunchWorkspace(
            input,
            threadId,
            prepareInBackground(input, threadId, runId, release),
          ).pipe(Effect.flatten),
        (release) => release,
      );
      if (
        runId === null ||
        (input.workspaceStrategy.type !== "worktree" && input.reusedWorktree === undefined)
      ) {
        return yield* prepare;
      }
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const projection = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      if (projection.runs.find((run) => run.id === runId)?.status !== "preparing") return;
      const interruption = threads
        .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === runId &&
              (stored.event.payload.status === "interrupted" ||
                stored.event.payload.status === "cancelled"),
          ),
          Stream.runHead,
          Effect.flatMap((event) => (Option.isSome(event) ? Effect.interrupt : Effect.never)),
        );
      yield* Effect.raceFirst(prepare, interruption);
    });
    yield* preparation.pipe(
      Effect.onError((cause) =>
        durable && Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : failPreparedRun(
              input,
              threadId,
              runId,
              Cause.hasInterruptsOnly(cause) ? "Worktree setup cancelled." : Cause.squash(cause),
            ),
      ),
      Effect.ignoreCause,
      Effect.ensuring(releasePreparation(input.commandId)),
      Effect.forkIn(preparationScope),
    );
  });

  const launch: ThreadLaunchService["Service"]["launch"] = Effect.fn("ThreadLaunchService.launch")(
    function* (request) {
      // Scratch has no Git repository. Normalize before folder allocation so
      // durable preparation and retries use the thread's own Scratch folder.
      const input: ThreadLaunchInput =
        request.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(request.projectId))
          ? { ...request, workspaceStrategy: { type: "root" } }
          : request;
      yield* ProjectCloneTracker.rejectCommandsDuringClone(cloneTracker, {
        type: "thread.create",
        projectId: input.projectId,
      }).pipe(Effect.mapError(mapError(input, "resolve-project")));
      const project = yield* projects.getById(input.projectId).pipe(
        Effect.mapError(mapError(input, "resolve-project")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(mapError(input, "resolve-project")("Project not found.")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (input.reuseExistingThread === true && input.threadId === undefined) {
        return yield* mapError(
          input,
          "update-thread",
        )("Reusing an existing thread requires a thread id.");
      }

      const launchReceipt = yield* readReceipt(input, input.commandId, "read-receipt");
      const shouldRoute =
        Option.isNone(launchReceipt) &&
        input.selectionSource === "default" &&
        input.reuseExistingThread !== true &&
        input.importedNativeThread === undefined;
      const readSettings = serverSettings.getSettings.pipe(
        Effect.mapError(mapError(input, "resolve-project")),
      );
      let settings: ServerSettingsSnapshot | undefined;
      let interactionMode = input.interactionMode;
      if (interactionMode === undefined) {
        settings = yield* readSettings;
        interactionMode =
          settings.projectSettingsOverrides[input.projectId]?.defaultInteractionMode ??
          Option.getOrUndefined(yield* projectFiles.load(project.workspaceRoot))
            ?.defaultInteractionMode ??
          settings.defaultInteractionMode;
      }
      let modelSelection =
        Option.getOrUndefined(launchReceipt)?.launchSelection ?? input.modelSelection;
      let runtimeMode = input.runtimeMode;
      return yield* Effect.gen(function* () {
        // Recover ids from accepted launch receipts before allocating; retries have no client id and new ids collide with receipts.
        const reusableLaunchReceipt =
          input.threadId === undefined &&
          Option.isSome(launchReceipt) &&
          launchReceipt.value.status === "accepted" &&
          launchReceipt.value.commandType === "thread.create"
            ? launchReceipt.value
            : undefined;
        const candidateThreadId =
          input.threadId ??
          reusableLaunchReceipt?.threadId ??
          (yield* ids.allocate
            .thread({ projectId: input.projectId })
            .pipe(Effect.mapError(mapError(input, "create-thread"))));

        if (reusableLaunchReceipt !== undefined) {
          const shell = yield* threads
            .getThreadShell(candidateThreadId)
            .pipe(Effect.mapError(mapError(input, "create-thread", candidateThreadId)));
          if (shell === null) {
            return yield* mapError(input, "create-thread", candidateThreadId)("Thread not found.");
          }
          if (shell.projectId !== input.projectId) {
            return yield* mapError(
              input,
              "resolve-project",
              candidateThreadId,
            )("Project identity changed.");
          }
        }

        if (input.reuseExistingThread === true && Option.isNone(launchReceipt)) {
          yield* validateReusableThread(input, candidateThreadId);
        }

        const allocateFolder = managedFolders
          .folderForThread({
            projectId: input.projectId,
            threadId: candidateThreadId,
            text: input.initialMessage?.text ?? input.title,
          })
          .pipe(Effect.mapError(mapError(input, "provision-worktree", candidateThreadId)));
        const workspaceStrategy: ThreadLaunchWorkspaceStrategy =
          input.workspaceStrategy.type === "root" && Option.isNone(launchReceipt)
            ? Option.match(
                yield* input.reuseExistingThread === true
                  ? withLaunchWorkspace(input, candidateThreadId, allocateFolder)
                  : allocateFolder,
                {
                  onNone: () => input.workspaceStrategy,
                  onSome: (worktreePath) => ({ type: "existing_worktree", worktreePath }),
                },
              )
            : input.workspaceStrategy;
        if (shouldRoute && workspaceStrategy.type !== "worktree") {
          const routingSettings = settings ?? (yield* readSettings);
          const providers = yield* providerRegistry.getProviders;
          const source = providers.find(
            ({ instanceId }) => instanceId === modelSelection.instanceId,
          );
          const effectiveRuntimeMode = providerRuntimeMode(
            runtimeMode,
            source?.supportedRuntimeModes,
          );
          const cwd =
            workspaceStrategy.type === "existing_worktree"
              ? workspaceStrategy.worktreePath
              : project.workspaceRoot;
          const [alternate] = yield* selectQuotaFailoverCandidates({
            sourceSelection: modelSelection,
            effectivePolicy: {
              runtimeMode: effectiveRuntimeMode,
              interactionMode,
              cwd,
            },
            settings: routingSettings,
            providers,
            projectId: input.projectId,
            purpose: "implicit-launch",
            now: yield* Clock.currentTimeMillis,
            runtimeModeAvailable: (instanceId) =>
              providerRegistry
                .runtimeModeLimits({ instanceId, scanCwd: cwd })
                .pipe(
                  Effect.map(
                    (limits) =>
                      limits !== null && !limits.some(({ mode }) => mode === effectiveRuntimeMode),
                  ),
                ),
          });
          if (alternate !== undefined) {
            modelSelection = alternate.selection;
            runtimeMode = effectiveRuntimeMode;
          }
        }
        yield* threads.assertProviderInstanceEnabled({
          projectId: input.projectId,
          commandId: input.commandId,
          instanceId: modelSelection.instanceId,
        });
        const initialBranch = yield* Effect.interruptible(
          launchBranch(workspaceStrategy, project.workspaceRoot),
        );
        const initialWorktreePath =
          workspaceStrategy.type === "existing_worktree" ? workspaceStrategy.worktreePath : null;
        const initialMessage =
          input.initialMessage === undefined
            ? undefined
            : {
                messageId:
                  input.initialMessage.messageId ??
                  (yield* ids.allocate
                    .message({ threadId: candidateThreadId, ordinal: 1 })
                    .pipe(Effect.mapError(mapError(input, "dispatch-message", candidateThreadId)))),
                text: input.initialMessage.text,
                ...(input.initialMessage.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: input.initialMessage.scheduledTaskId }),
                ...(input.initialMessage.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: input.initialMessage.senderThreadId }),
                attachments: input.initialMessage.attachments,
                ...(input.initialMessage.context ? { context: input.initialMessage.context } : {}),
                ...(input.initialMessage.outputSchema === undefined
                  ? {}
                  : { outputSchema: input.initialMessage.outputSchema }),
                ...(input.initialMessage.suppressedRosterIds === undefined
                  ? {}
                  : { suppressedRosterIds: input.initialMessage.suppressedRosterIds }),
                ...(input.generateTitle === true ? { titleSeed: input.title } : {}),
              };
        const claimDispatch =
          input.reuseExistingThread === true
            ? threads.dispatch({
                type: "thread.metadata.update",
                commandId: input.commandId,
                threadId: candidateThreadId,
                expectedEmpty: true,
              })
            : threads.dispatch({
                type: "thread.create",
                commandId: input.commandId,
                threadId: candidateThreadId,
                projectId: input.projectId,
                title: input.title,
                ...(input.titleRenamed === true ? { titleRenamed: true } : {}),
                modelSelection,
                runtimeMode,
                interactionMode,
                branch: initialBranch,
                worktreePath: initialWorktreePath,
                ...(input.importedNativeThread === undefined
                  ? {}
                  : { importedNativeThread: input.importedNativeThread }),
                ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
                ...(input.delegatedFrom === undefined
                  ? {}
                  : { delegatedFrom: input.delegatedFrom }),
                ...(input.workflowRun === undefined ? {} : { workflowRun: input.workflowRun }),
                ...(input.launchedByThreadId === undefined
                  ? {}
                  : { launchedByThreadId: input.launchedByThreadId }),
                createdBy: input.createdBy,
                creationSource: input.creationSource,
                ...(initialMessage === undefined
                  ? {}
                  : { initialMessage: { ...initialMessage, workspaceStrategy } }),
              });
        const claimed = yield* claimDispatch.pipe(
          Effect.mapError(
            mapError(
              input,
              input.reuseExistingThread === true ? "update-thread" : "create-thread",
              candidateThreadId,
            ),
          ),
        );
        const threadId =
          claimed.storedEvents.find((stored) => stored.event.type.startsWith("thread."))?.event
            .threadId ?? candidateThreadId;
        // An atomic create already returned the thread and its preparing run. Do not
        // put a fallible shell read between that commit and the scheduling reservation.
        const createdThread = claimed.storedEvents.find(
          ({ event }) => event.type === "thread.created",
        )?.event;
        const committedThread =
          createdThread?.type === "thread.created" && claimed.replayed !== true
            ? createdThread.payload
            : yield* threads
                .getThreadShell(threadId)
                .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        if (committedThread?.projectId !== input.projectId) {
          return yield* mapError(input, "update-thread", threadId)("Project identity changed.");
        }
        let runId: RunId | null = null;
        let messageSequence: number | undefined;
        let messageWasAlreadyAccepted = false;
        if (initialMessage !== undefined) {
          // A new thread's claim carries its first message. A reused thread, or a replayed
          // claim that carried none, takes it in a command of its own.
          let accepted = claimed;
          runId = launchRunId(claimed.storedEvents);
          if (
            runId === null &&
            claimed.replayed === true &&
            input.reuseExistingThread !== true &&
            creationIncludedMessage(claimed.sequence, claimed.storedEvents)
          ) {
            runId = ids.derive.run({ threadId, ordinal: 1 });
          }
          if (runId === null) {
            const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
            const messageReceipt = yield* readReceipt(input, messageCommandId, "dispatch-message");
            messageWasAlreadyAccepted = Option.isSome(messageReceipt);
            // The create's committed model also covers a concurrent claim or an older receipt.
            const created =
              claimed.replayed === true && input.reuseExistingThread !== true
                ? claimed.storedEvents.find(({ event }) => event.type === "thread.created")?.event
                : undefined;
            const committedSelection =
              Option.getOrUndefined(launchReceipt)?.launchSelection ??
              (created?.type === "thread.created"
                ? created.payload.modelSelection
                : modelSelection);
            accepted = yield* threads
              .dispatch({
                ...initialMessage,
                type: "message.dispatch",
                commandId: messageCommandId,
                threadId,
                modelSelection: committedSelection,
                dispatchMode: { type: "defer_start", workspaceStrategy },
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              })
              .pipe(
                // An agent's launch can land on a thread that a replay, or a concurrent
                // launch with the same key, created with broader modes. The orchestrator
                // refuses the message under the thread's lock; the user's own clients
                // launch into their own drafts, whatever modes those hold.
                input.createdBy === "agent"
                  ? Effect.provideService(DispatchModeLimit, {
                      runtimeMode: input.runtimeMode,
                      interactionMode,
                    })
                  : (effect) => effect,
                Effect.mapError(mapError(input, "dispatch-message", threadId)),
              );
            runId = launchRunId(accepted.storedEvents);
          }
          // A concurrent retry can read no receipt and still replay the dispatch.
          messageWasAlreadyAccepted ||= accepted.replayed === true;
          messageSequence = accepted.sequence;
          if (runId === null && accepted.replayed !== true) {
            return yield* mapError(
              input,
              "dispatch-message",
              threadId,
            )("Initial message was accepted without a durable run.");
          }
        }

        // Fork preparation before the full projection read; it is only part of the reply.
        const shouldSchedule =
          runId !== null || (initialMessage === undefined && Option.isNone(launchReceipt));
        if (shouldSchedule && (yield* reservePreparation(input.commandId))) {
          yield* Effect.gen(function* () {
            const current =
              runId === null
                ? null
                : yield* threads
                    .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
                    .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
            if (
              current !== null &&
              !current.runs.some((run) => run.id === runId && run.status === "preparing")
            ) {
              return yield* releasePreparation(input.commandId);
            }
            const boundWorktreePath = current?.thread.worktreePath ?? null;
            // A retry prepares the worktree the accepted launch asked for, not the
            // retry's own strategy, whose defaults may resolve differently.
            const accepted = current?.runs.find((run) => run.id === runId)?.workspacePreparation;
            const preparationStrategy: ThreadLaunchWorkspaceStrategy =
              Option.isSome(launchReceipt) &&
              (accepted?.type === "worktree" || accepted?.type === "existing_worktree")
                ? accepted
                : Option.isSome(launchReceipt) &&
                    workspaceStrategy.type === "root" &&
                    boundWorktreePath !== null
                  ? {
                      type: "existing_worktree",
                      worktreePath: boundWorktreePath,
                      branch: workspaceStrategy.branch,
                    }
                  : workspaceStrategy;
            // The thread's link decides, as it does when preparation is retried: a request
            // that reuses a thread names none.
            const { linkOrigin: _requestLinkOrigin, ...preparation } = input;
            // The accepted run's message says who asked, as it does when preparation is
            // retried: a request that repeats the launch may name someone else.
            const acceptedRun = current?.runs.find((run) => run.id === runId);
            const acceptedMessages =
              acceptedRun === undefined
                ? null
                : (yield* threads
                    .getThreadRecords(threadId, ["messages"], {
                      messageIds: [acceptedRun.userMessageId],
                    })
                    .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))).messages;
            const askedBy =
              current === null || acceptedRun === undefined || acceptedMessages === null
                ? input.createdBy === "agent"
                  ? { askedByAgent: { threadId: input.initialMessage?.senderThreadId } }
                  : {}
                : askedByAgent(
                    current.thread,
                    acceptedMessages.find((message) => message.id === acceptedRun.userMessageId),
                  );
            yield* schedulePreparation(
              {
                ...preparation,
                ...askedBy,
                workspaceStrategy: preparationStrategy,
                ...(committedThread.linkOrigin === undefined
                  ? {}
                  : { linkOrigin: committedThread.linkOrigin }),
              },
              threadId,
              runId,
            );
          }).pipe(
            Effect.onError((cause) =>
              failPreparedRun(input, threadId, runId, Cause.squash(cause)).pipe(
                Effect.ensuring(releasePreparation(input.commandId)),
              ),
            ),
          );
        }
        const projection = yield* threads
          .getThreadProjection(threadId)
          .pipe(Effect.mapError(mapError(input, "create-thread", threadId)));

        return {
          threadId,
          projection,
          // An attempt that failed after claiming the thread recorded nothing, so
          // only a repeat of the final write counts as resumed.
          resumed:
            input.initialMessage === undefined
              ? Option.isSome(launchReceipt) || claimed.replayed === true
              : messageWasAlreadyAccepted,
          ...(messageSequence === undefined ? {} : { sequence: messageSequence }),
        };
      });
    },
    // The message commits a preparing run that only this call schedules, so a
    // caller that goes away must not stop the launch between the two.
    Effect.uninterruptible,
  );

  const prepareDurableRun = Effect.fn("ThreadLaunchService.prepareDurableRun")(function* (
    input: ThreadLaunchPreparationInput,
  ) {
    const afterSequence = yield* threads.getThreadEventSequence(input.threadId);
    const scheduled = yield* Effect.gen(function* () {
      const { thread, runs } = yield* threads.getThreadRecords(input.threadId, ["runs"], {
        runIds: [input.runId],
      });
      const run = runs.find((candidate) => candidate.id === input.runId);
      const workspacePreparation = run?.workspacePreparation;
      if (run?.status !== "preparing" || workspacePreparation === undefined) return false;
      if (yield* reservePreparation(input.commandId)) {
        yield* scheduleRunPreparation(input, thread, run, workspacePreparation, true).pipe(
          Effect.onError(() => releasePreparation(input.commandId)),
        );
      }
      return true;
    }).pipe(Effect.exit);
    if (Exit.isFailure(scheduled)) {
      if (Cause.hasInterruptsOnly(scheduled.cause)) return yield* Effect.failCause(scheduled.cause);
      yield* failPreparedRun(
        input,
        input.threadId,
        input.runId,
        Cause.squash(scheduled.cause),
        true,
      );
    } else if (!scheduled.value) return;
    yield* threads
      .streamStoredEventsFrom({
        threadId: input.threadId,
        afterSequence,
        eventType: "run.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.payload.id === input.runId &&
            stored.event.payload.status !== "preparing",
        ),
        Stream.runHead,
      );
  });

  const retryPreparation: ThreadLaunchService["Service"]["retryPreparation"] = Effect.fn(
    "ThreadLaunchService.retryPreparation",
  )(function* (input) {
    // The commit enqueues the preparation, so a caller that goes away cannot strand the run.
    return yield* threads.dispatch({
      type: "prepared-run.retry",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: input.runId,
      ...(input.suppressedRosterIds === undefined
        ? {}
        : { suppressedRosterIds: input.suppressedRosterIds }),
    });
  });

  const scheduleRunPreparation = Effect.fn("ThreadLaunchService.scheduleRunPreparation")(function* (
    input: ThreadLaunchPreparationInput,
    thread: OrchestrationV2ThreadProjection["thread"],
    run: OrchestrationV2ThreadProjection["runs"][number],
    workspacePreparation: ThreadLaunchWorkspaceStrategy,
    durable: boolean,
  ) {
    const { messages } = yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    const reuse =
      workspacePreparation.type === "worktree" &&
      workspacePreparation.reservationPath === undefined &&
      thread.worktreePath !== null &&
      thread.branch !== null
        ? {
            strategy: {
              type: "existing_worktree" as const,
              worktreePath: thread.worktreePath,
              branch: thread.branch,
            },
            reusedWorktree: { baseRef: workspacePreparation.baseRef },
          }
        : null;
    return yield* schedulePreparation(
      {
        commandId: input.commandId,
        projectId: thread.projectId,
        workspaceStrategy: reuse?.strategy ?? workspacePreparation,
        ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
        ...askedByAgent(thread, message),
        ...(reuse === null ? {} : { reusedWorktree: reuse.reusedWorktree }),
        ...(message === undefined
          ? {}
          : {
              initialMessage: {
                text: message.text,
                attachments: message.attachments,
                ...(message.context ? { context: message.context } : {}),
                ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
              },
            }),
      },
      input.threadId,
      run.id,
      durable,
    );
  });

  return ThreadLaunchService.of({
    launch,
    initialMessageWasAccepted,
    checkWorktreeBase,
    isNonGitProject,
    worktreesDirectory: taskFolders.worktreesDirectory,
    retryPreparation,
    prepareDurableRun,
  });
});

export const layer = Layer.effect(ThreadLaunchService, make);
