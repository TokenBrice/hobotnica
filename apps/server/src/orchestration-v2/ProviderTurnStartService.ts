import { SLASH_COMMAND_PATTERN } from "@hobotnica/shared/model";
import { makeMatchedRosterContext } from "./MatchedRosterContext.ts";
import { projectComposerContextForProvider } from "@hobotnica/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@hobotnica/shared/assistantCitations";
import {
  CommandId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  isRuntimeModeAbove,
  RunId,
  type RunAttemptId,
  type NodeId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as ServerConfig from "../config.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import {
  canonicalWorkspacePath,
  taskFolderWorkspaceRoots,
  withFreshTurnStartReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import type * as GitManager from "../git/GitManager.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import type * as ServerSettings from "../serverSettings.ts";
import {
  makeRestoreMissingWorktree,
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as EventSink from "./EventSink.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { exceededDispatchModeLimit, unrecordedContinuationModes } from "./DispatchModeLimit.ts";
import { isScheduledFreshRun } from "./contextBoundary.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { unsentManualContinuationSource } from "@hobotnica/shared/orchestrationV2ManualContinuation";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import { effectiveQuotaPolicy } from "./QuotaRoutingService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  isProviderTurnStartError,
  makeAttempt,
  ProviderTurnStartError,
} from "./turnStart/attempt.ts";
import { prepareHandoffHistory, selectPendingHandoffs } from "./turnStart/handoffHistory.ts";
import {
  CUT_TURN_SETTLED,
  loadNativeThread,
  openNativeSession,
} from "./turnStart/loadNativeThread.ts";
import { deliverHandoffs } from "./turnStart/deliverHandoffs.ts";
export { isProviderTurnStartError } from "./turnStart/attempt.ts";

class WorktreeSetupScriptFailedError extends Schema.TaggedError<WorktreeSetupScriptFailedError>()(
  "WorktreeSetupScriptFailedError",
  { worktreePath: Schema.String, exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message(): string {
    return `Setup script exited with ${this.exitCode ?? "no exit code"} in '${this.worktreePath}'.`;
  }
}

/** Missing execution records cannot be repaired by retrying a start. */
export class ProviderTurnStartRunStateMissingError extends Schema.TaggedError<ProviderTurnStartRunStateMissingError>()(
  "ProviderTurnStartRunStateMissingError",
  {
    runId: RunId,
  },
) {}

export const isProviderTurnStartRunStateMissingError = Schema.is(
  ProviderTurnStartRunStateMissingError,
);
const START_GAVE_UP_MESSAGE =
  "Hobotnica could not start this turn. Send the message again; if it keeps failing, check the server logs.";
export interface ProviderTurnStartServiceV2Shape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
  }) => Effect.Effect<void, ProviderTurnStartError>;
  readonly failStartingRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
  }) => Effect.Effect<void, ProviderTurnStartError | ProviderTurnStartRunStateMissingError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("hobotnica/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | GitManager.GitManager
  | GitVcsDriver.GitVcsDriver
  | ProjectService.ProjectService
  | WorktreeSetupRunner.WorktreeSetupRunner
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | TaskFolders.TaskFolders
  | ThreadWorktreeRestore
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const taskFolders = Option.getOrUndefined(yield* Effect.serviceOption(TaskFolderStore));
    const matchedRosterContext = yield* makeMatchedRosterContext;
    const setupScripts = yield* WorktreeSetupRunner.WorktreeSetupRunner;
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const restoreMissingWorktree = yield* makeRestoreMissingWorktree;
    const worktreeRestore = yield* ThreadWorktreeRestore;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const setupCompletions = yield* FiberSet.make<unknown, unknown>();
    const {
      makeRunControls,
      readInheritedBackgroundTurnItems,
      settleRunBeforeStart,
      makeSettleStartFailure,
      restartStopGuard,
    } = makeAttempt({ eventSink, idAllocator, projectionStore });

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly willRetry?: boolean;
      },
      captureStartingRun: (run: OrchestrationV2Run) => void,
    ) {
      const { runId } = input;
      const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (run.status !== "starting") {
        return;
      }
      captureStartingRun(run);
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      const {
        handoffs,
        carriedSideChatHandoffs,
        sideChatHandoff,
        nativeForkTransfer,
        delegatedTransfer,
        previousDelegatedHandoff,
      } = selectPendingHandoffs({ projection, run, threadId: input.threadId });
      if (
        rootNode === undefined ||
        attempt === undefined ||
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new ProviderTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      if (
        carriedSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        const updatedAt = yield* DateTime.now;
        const retired = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(carriedSideChatHandoffs, (handoff) =>
            Effect.map(idAllocator.allocate.event({ threadId: projection.thread.id }), (id) => ({
              id,
              type: "context-handoff.updated" as const,
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, status: "superseded" as const, updatedAt },
            })),
          ),
        });
        if (!retired.committed) return;
      }
      const manualResume =
        run.manualContinuationOfRunId !== undefined && attempt.reason !== "steering_restart";
      const resumeSource = manualResume
        ? unsentManualContinuationSource(run, projection)
        : undefined;
      const unsentResumeMessage =
        resumeSource !== undefined
          ? projection.messages.find((source) => source.id === resumeSource.userMessageId)
          : undefined;
      const providerMessage = unsentResumeMessage ?? message;
      const settleStartFailure = makeSettleStartFailure({
        run,
        rootNode,
        attempt,
        turnItems: projection.turnItems,
        providerThreadId: providerThread.id,
      });
      if (
        expandAssistantCitationsForProvider(providerMessage.text).length >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        yield* settleRunBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "expanded-input-too-long",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Message is too long",
            failure: makeProviderFailure({
              class: "validation_error",
              message: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
            }),
          },
        });
        return;
      }
      if (
        providerMessage.attachments.length === 0 &&
        SLASH_COMMAND_PATTERN.test(providerMessage.text.trimStart())
      ) {
        const isEmptyCompaction =
          providerMessage.text.trim().toLowerCase() === "/compact" && !projection.hasConversation;
        // Preparation may select a new provider; account commands still target the last native session.
        const nativeThreads = new Map(
          projection.providerThreads
            .filter(
              (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
            )
            .map((candidate) => [candidate.id, candidate]),
        );
        const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
          (previous, candidate) =>
            candidate.ordinal < run.ordinal &&
            candidate.providerThreadId !== null &&
            nativeThreads.has(candidate.providerThreadId) &&
            (previous === undefined || candidate.ordinal > previous.ordinal)
              ? candidate
              : previous,
          undefined,
        );
        const nativeThread = nativeThreads.get(
          previousNativeRun?.providerThreadId ??
            projection.thread.activeProviderThreadId ??
            providerThread.id,
        );
        const authInstanceId = nativeThread?.providerInstanceId ?? run.providerInstanceId;
        const authResult = isEmptyCompaction
          ? null
          : yield* Effect.result(
              providerAuth.tryHandlePromptCommand({
                instanceId: authInstanceId,
                text: projectComposerContextForProvider({
                  text: providerMessage.text,
                  records: providerMessage.context?.records ?? [],
                }),
                hasAttachments: false,
                // A scheduled delivery keeps its task author's createdBy.
                sentByPerson:
                  providerMessage.createdBy === "user" &&
                  providerMessage.scheduledTaskId === undefined,
              }),
            );
        if (isEmptyCompaction || authResult?._tag === "Failure" || authResult?.success) {
          const now = yield* DateTime.now;
          const failure = isEmptyCompaction
            ? makeProviderFailure({
                class: "validation_error",
                message: "Start a conversation before compacting this thread.",
              })
            : authResult?._tag === "Failure"
              ? makeProviderFailure({
                  class: "permission_error",
                  message: authResult.failure.detail,
                })
              : undefined;
          const status = failure === undefined ? "completed" : "failed";
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: isEmptyCompaction ? "empty-compaction" : "provider-sign-out",
            status,
            now,
            startedAt: now,
            providerInstanceId: authInstanceId,
            itemProviderThreadId: nativeThread?.id ?? providerThread.id,
            item:
              failure !== undefined
                ? {
                    type: "error",
                    title: isEmptyCompaction
                      ? "Cannot compact an empty thread"
                      : "Provider sign-out failed",
                    failure,
                  }
                : {
                    type: "command_execution",
                    title: "Provider signed out",
                    input: providerMessage.text.trim(),
                    output: "Provider signed out",
                    exitCode: 0,
                  },
            providerThreadUpdate: {
              ...providerThread,
              status:
                providerThread.status === "error"
                  ? "error"
                  : providerThread.nativeThreadRef === null
                    ? "not_loaded"
                    : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      const { worktreePath: checkout } = projection.thread;
      const restoreCheckout = restoreMissingWorktree(
        projection.thread,
        false,
        projectionStore.getThreadRecords(projection.thread.id, []).pipe(
          Effect.map(({ thread }) => thread),
          Effect.mapError(
            (cause) =>
              new WorktreeRecreateError({
                worktreePath: projection.thread.worktreePath ?? "",
                branch: projection.thread.branch ?? "",
                cause,
              }),
          ),
        ),
      );
      // Only recreating the checkout needs the exclusive lease. Opening or resuming a provider
      // session can take minutes, and seats sharing this worktree must not queue behind it.
      const recreateResult = yield* Effect.result(
        checkout === null
          ? restoreCheckout
          : canonicalWorkspacePath(fileSystem, path, path.resolve(checkout)).pipe(
              Effect.flatMap((cwd) => withWorkspaceLease(cwd, restoreCheckout)),
            ),
      );
      if (recreateResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recreateResult.failure;
        yield* settleStartFailure({
          signal: "worktree-recreate-failure",
          title: "Couldn't recreate thread workspace",
          error: recreateResult.failure,
          message: recreateResult.failure.message,
        });
        return;
      }
      const recreatedBeforeDispatch = yield* worktreeRestore.takeRecreated(projection.thread.id);
      const recreated =
        recreateResult.success ??
        (recreatedBeforeDispatch?.worktreePath === projection.thread.worktreePath
          ? recreatedBeforeDispatch
          : undefined);
      if (recreated !== undefined) {
        const { project, worktreePath } = recreated;
        // Opening the setup terminal takes its own workspace lease.
        return {
          worktreeSetup: Effect.gen(function* () {
            const setupResult = yield* Effect.result(
              Effect.gen(function* () {
                const access = yield* TaskFolders.projectCommandsForSetup(
                  projection.thread.linkOrigin,
                  message.createdBy === "agent"
                    ? (message.senderThreadId ?? projection.thread.id)
                    : undefined,
                  projectionStore.getThreadShell,
                );
                if (access !== "permitted") return;
                const setup = yield* setupScripts.runForThread({
                  threadId: projection.thread.id,
                  projectId: project.id,
                  projectCwd: project.workspaceRoot,
                  worktreePath,
                  project,
                  observeCompletion: { standalone: true },
                });
                if (setup.status !== "started" || !setup.completion) return;
                if (setup.async) {
                  yield* FiberSet.run(setupCompletions)(setup.completion);
                } else {
                  const { exitCode } = yield* setup.completion;
                  if (exitCode !== 0)
                    return yield* new WorktreeSetupScriptFailedError({ worktreePath, exitCode });
                }
              }),
            );
            if (setupResult._tag === "Failure") {
              yield* settleStartFailure({
                signal: "worktree-setup-failure",
                title: "Couldn't set up restored workspace",
                error: setupResult.failure,
                message: setupResult.failure.message,
              });
              return;
            }
            yield* startWithWorkspaceReservation(input);
          }),
        };
      }
      const inheritedResult = yield* Effect.result(
        readInheritedBackgroundTurnItems({
          threadId: projection.thread.id,
          providerThreadId: providerThread.id,
          runOrdinal: run.ordinal,
        }),
      );
      if (inheritedResult._tag === "Failure") {
        if (input.willRetry === true) return yield* inheritedResult.failure;
        yield* settleStartFailure({
          signal: "runtime-recovery-read-failure",
          title: "Couldn't read thread state",
          error: inheritedResult.failure,
        });
        return;
      }
      const inheritedBackgroundTurnItems = inheritedResult.success;
      const providerSessionId = providerThread.providerSessionId;
      const runControls = makeRunControls({
        rootNodeId: rootNode.id,
        threadId: projection.thread.id,
        runId: run.id,
        attemptId: attempt.id,
        providerThreadId: providerThread.id,
        runOrdinal: run.ordinal,
        worktreePath: projection.thread.worktreePath,
        inheritedBackgroundTurnItems,
      });
      const { isCurrentAttemptInStatus } = runControls;

      // Read-only access belongs to the run, so a person's turn after a takeover is writable.
      const { workspaceAccess: _threadAccess, ...turnThread } = projection.thread;
      const setupRunning = yield* (
        setupScripts.isActive?.(projection.thread.id, "setup") ?? Effect.succeed(false)
      );
      const resolvedPolicy = yield* runtimePolicy
        .resolve({
          thread:
            run.workspaceAccess === undefined
              ? turnThread
              : { ...turnThread, workspaceAccess: run.workspaceAccess },
          modelSelection: run.modelSelection,
          ...(setupRunning ? { setupScriptRunning: true } : {}),
        })
        .pipe(Effect.result);
      if (resolvedPolicy._tag === "Failure") return yield* resolvedPolicy.failure;
      const isMaintenance = run.maintenanceExpiresAt !== undefined;
      const capCeiling =
        run.requiredNativeSessionId === undefined || isMaintenance
          ? undefined
          : (run.turnLimitContinuationModes ?? unrecordedContinuationModes);
      const resolvedRuntimePolicy =
        capCeiling === undefined ||
        isRuntimeModeAbove(capCeiling.runtimeMode, resolvedPolicy.success.maxRuntimeMode)
          ? resolvedPolicy.success
          : { ...resolvedPolicy.success, maxRuntimeMode: capCeiling.runtimeMode };
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const quotaPolicy = effectiveQuotaPolicy(resolvedRuntimePolicy);
      if (run.requiredQuotaPolicy !== undefined && run.requiredQuotaPolicy !== quotaPolicy) {
        yield* settleStartFailure({
          signal: "quota-policy-changed",
          title: "Runtime policy changed before quota continuation",
          error: new ProviderAdapter.ProviderAdapterProtocolError({
            driver: providerThread.driver,
            detail: "Review this thread's runtime policy before continuing.",
          }),
        });
        return;
      }
      if (
        capCeiling !== undefined &&
        exceededDispatchModeLimit(capCeiling, projection.thread) !== undefined
      ) {
        yield* settleStartFailure({
          signal: "delegated-continuation-above-ceiling",
          title: "Thread mode exceeds the capped attempt's authority",
          error: new ProviderAdapter.ProviderAdapterProtocolError({
            driver: providerThread.driver,
            detail:
              "Lower the thread modes to continue the delegated task in its original session.",
          }),
        });
        return;
      }
      const opened = yield* openNativeSession({
        eventSink,
        idAllocator,
        providerSessions,
        settleRunBeforeStart,
        willRetry: input.willRetry,
        projection,
        run,
        rootNode,
        attempt,
        providerThread,
        settleStartFailure,
        providerSessionId,
        isCurrentAttemptInStatus,
        isMaintenance,
        resolvedRuntimePolicy,
      });
      if (opened === undefined || opened === CUT_TURN_SETTLED) return opened;
      const { session, requiredSessionId } = opened;
      const history = yield* prepareHandoffHistory({
        contextHandoffService,
        idAllocator,
        projectionStore,
        matchedRosterContext,
        threadId: input.threadId,
        projection,
        run,
        providerThread,
        delegatedTransfer,
        providerMessage,
        resolvedRuntimePolicy,
        session,
      });
      const loaded = yield* loadNativeThread({
        eventSink,
        contextHandoffService,
        idAllocator,
        projectionStore,
        providerSessions,
        turnItemPositions,
        willRetry: input.willRetry,
        threadId: input.threadId,
        projection,
        run,
        rootNode,
        attempt,
        providerThread,
        delegatedTransfer,
        previousDelegatedHandoff,
        handoffs,
        nativeForkTransfer,
        providerMessage,
        settleStartFailure,
        providerSessionId,
        isCurrentAttemptInStatus,
        isMaintenance,
        resolvedRuntimePolicy,
        opened,
        history,
      });
      if (loaded === undefined) return;
      const {
        loadedProviderThread,
        effectiveHandoffs,
        resumeFellBack,
        resumedHandoffContext,
        resumedRetryHandoff,
        portableForkFallback,
        recoveryTurnItem,
      } = loaded;
      const {
        handoffContextForThread,
        prepareRetryHandoff,
        userText,
        restartNote,
        noteContinuation,
      } = history;
      const now = yield* DateTime.now;
      const handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedProviderThread);
      const {
        sameNativeThread,
        handoffUsage,
        acceptedAttempts,
        nativeInputRunIds,
        legacyInputRunIds,
      } = handoffContext;
      const retryHandoff =
        resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext, resumeFellBack));
      const carriesPendingContext =
        delegatedTransfer !== undefined ||
        effectiveHandoffs.length > 0 ||
        retryHandoff.handoffs.length > 0 ||
        retryHandoff.attachments.length > 0 ||
        sideChatHandoff !== undefined ||
        restartNote !== "" ||
        noteContinuation;
      // Pending context turns the resume into a prompted turn, which needs no native resume.
      if (
        manualResume &&
        unsentResumeMessage === undefined &&
        session.resumeTurn === undefined &&
        !carriesPendingContext
      ) {
        yield* settleStartFailure({
          signal: "resume-unsupported",
          title: "Native resume is unavailable",
          error: new ProviderAdapter.ProviderResumeUnsupportedError({
            driver: session.driver,
            providerThreadId: providerThread.id,
          }),
        });
        return;
      }
      const runningProviderThread: OrchestrationV2ProviderThread = {
        ...loadedProviderThread,
        contextUsage: handoffUsage,
        id: providerThread.id,
        driver: session.driver,
        providerInstanceId: run.providerInstanceId,
        providerSessionId,
        appThreadId: projection.thread.id,
        ownerNodeId: providerThread.ownerNodeId,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds:
          portableForkFallback === undefined
            ? providerThread.handoffIds
            : [...providerThread.handoffIds, portableForkFallback.id],
        forkedFrom: portableForkFallback === undefined ? providerThread.forkedFrom : null,
        status: "active",
        createdAt: providerThread.createdAt,
        updatedAt: now,
      };
      const runningRun: OrchestrationV2Run = {
        ...run,
        status: "running",
        startedAt: run.startedAt ?? now,
      };
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningProviderThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
        status: "running",
        startedAt: now,
        ...(quotaPolicy === undefined ? {} : { quotaPolicyAtStart: quotaPolicy }),
        ...(projection.thread.quotaSelectionRevision === undefined
          ? {}
          : { quotaSelectionRevision: projection.thread.quotaSelectionRevision }),
        startedModes: {
          runtimeMode: projection.thread.runtimeMode,
          interactionMode: projection.thread.interactionMode,
        },
      };
      const runningRootNode: OrchestrationV2ExecutionNode = {
        ...rootNode,
        status: "running",
        startedAt: now,
      };
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: yield* idAllocator.allocate.event({
            threadId: projection.thread.id,
            providerSessionId,
          }),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: session.providerSession,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningProviderThread,
        },
        ...(nativeForkTransfer === undefined ||
        portableForkFallback !== undefined ||
        runningProviderThread.nativeThreadRef === null
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                driver: session.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "consumed" as const,
                  resolution: {
                    strategy: "native_fork" as const,
                    providerThreadRef: runningProviderThread.nativeThreadRef,
                  },
                  error: null,
                  updatedAt: now,
                  consumedAt: now,
                },
              },
            ]),
        // Shown only once the replacement session commits with the running transition.
        ...(recoveryTurnItem === undefined
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: recoveryTurnItem,
              },
            ]),
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRun,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run-attempt.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningAttempt,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "node.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRootNode,
        },
      ];
      const writeRunning = eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        ...restartStopGuard(attempt),
        loadedFromBackgroundTasks: providerThread.pendingBackgroundTasks ?? [],
        events,
      });
      // Stop chooses the old or replacement turn under this lock. Only serialize
      // the transition itself, so provider I/O never holds up Stop.
      const runningWrite = yield* attempt.reason === "steering_restart"
        ? threadCommands.withLock(run.threadId, writeRunning)
        : writeRunning;
      if (!runningWrite.committed) {
        return;
      }
      // The write merged in what an older run or an idle compaction stored since this run read
      // the thread. `deliverHandoffs` recognizes this thread by reference, so build it once.
      const [storedProviderThread] = runningWrite.storedEvents.flatMap(({ event }) =>
        event.type === "provider-thread.updated" ? [event.payload] : [],
      );
      const pendingBackgroundTasks = storedProviderThread?.pendingBackgroundTasks;
      const committedProviderThread: OrchestrationV2ProviderThread =
        storedProviderThread === undefined
          ? runningProviderThread
          : {
              ...runningProviderThread,
              pendingBackgroundTasks,
              nativeMetadata: storedProviderThread.nativeMetadata,
            };
      // Delegated (app_owned) children run their own runs; routing them here ingests their items twice.
      const routableSubagents = projection.subagents.filter(
        (subagent) =>
          subagent.origin === "provider_native" &&
          RunExecutionService.canRouteRelatedSubagent(subagent.status),
      );
      const { decoratedSession, loadDroppedInlineHandoffs } = yield* deliverHandoffs({
        eventSink,
        contextHandoffService,
        idAllocator,
        projectionStore,
        thread: projection.thread,
        run,
        attempt,
        providerThread,
        delegatedTransfer,
        previousDelegatedHandoff,
        sideChatHandoff,
        providerSessionId,
        isCurrentAttemptInStatus,
        session,
        effectiveHandoffs,
        history,
        handoffContext,
        retryHandoff,
        carriesPendingContext,
        runningProviderThread: committedProviderThread,
        runningAttempt,
      });
      return runExecution.startRootRun({
        commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
        appThread: projection.thread,
        providerSessionId,
        session: decoratedSession,
        run: runningRun,
        rootNode: runningRootNode,
        checkpointScope,
        providerThread: committedProviderThread,
        attempt: runningAttempt,
        attemptId: attempt.id,
        loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
        ...(!pendingBackgroundTasks?.length
          ? {}
          : {
              loadPendingBackgroundTasks: () =>
                runControls.loadPendingBackgroundTasks(pendingBackgroundTasks),
            }),
        relatedThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
        relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
        ),
        providerTurnOrdinal:
          Math.max(
            0,
            ...projection.providerTurns
              .filter((turn) => turn.providerThreadId === providerThread.id)
              .map((turn) => turn.ordinal),
          ) + 1,
        resume: manualResume && unsentResumeMessage === undefined,
        nativeThreadHasTurns:
          requiredSessionId !== undefined ||
          nativeInputRunIds.size > 0 ||
          (legacyInputRunIds.size > 0 &&
            sameNativeThread &&
            !acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
        shouldStartProviderTurn: runControls.shouldStartProviderTurn,
        shouldFinalizeRun: runControls.shouldFinalizeRun,
        hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
        loadRunInterruptReason: runControls.loadRunInterruptReason,
        hasWorkspaceMoved: runControls.hasWorkspaceMoved,
        loadDroppedInlineHandoffs,
        loadUnsettledWork: runControls.loadUnsettledWork,
        message: {
          messageId: message.id,
          text: userText,
          attachments: providerMessage.attachments,
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
      });
    });

    const startWithWorkspaceReservation: ProviderTurnStartServiceV2Shape["start"] = Effect.fn(
      "ProviderTurnStartService.start",
    )(
      function* (input) {
        let startingRun: OrchestrationV2Run | undefined;
        const captureStartingRun = (run: OrchestrationV2Run) => {
          startingRun = run;
        };
        return yield* Effect.gen(function* () {
          // Storage cleanup and layout changes reserve the same roots, so none can rewrite
          // them during startup; the provider turn runs after the reservation is released.
          // Startups do not exclude each other: seats sharing a worktree open concurrently.
          const readWorkspace = Effect.gen(function* () {
            const { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
            const project =
              thread.worktreePath !== null && taskFolders === undefined
                ? undefined
                : Option.getOrUndefined(
                    yield* projects.getById(thread.projectId, { includeDeleted: true }),
                  );
            const cwd = thread.worktreePath ?? project?.workspaceRoot;
            const taskFolder =
              cwd === undefined || thread.worktreePath === null || taskFolders === undefined
                ? null
                : yield* taskFolders.findContaining(cwd);
            const roots =
              cwd === undefined
                ? []
                : [
                    path.resolve(cwd),
                    ...(taskFolder === null
                      ? (project?.trackedFolders?.map(({ path }) => path) ?? [])
                      : taskFolderWorkspaceRoots(taskFolder)),
                  ];
            return { thread, cwd, roots };
          });
          // Settling a turn a restart cut off changes what a start reads, so it starts once more.
          const startSettled = start(input, captureStartingRun).pipe(
            Effect.filterOrElse(
              (started) => started !== CUT_TURN_SETTLED,
              () => start(input, captureStartingRun),
            ),
            Effect.map((started) => (started === CUT_TURN_SETTLED ? undefined : started)),
          );
          const providerTurn = yield* withFreshTurnStartReservation(
            fileSystem,
            path,
            readWorkspace,
            () => startSettled,
          );
          if (providerTurn !== undefined && "worktreeSetup" in providerTurn) {
            yield* providerTurn.worktreeSetup;
          } else if (providerTurn !== undefined) {
            // Run execution owns finalization after the running write. A later
            // failure must not settle a replacement attempt committed by steering.
            yield* providerTurn.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning(
                    "Run execution failed after starting",
                    { runId: input.runId },
                    cause,
                  ),
              ),
            );
          }
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.fail(
                new ProviderTurnStartError({
                  runId: input.runId,
                  cause: Cause.squash(cause),
                  ...(startingRun?.activeAttemptId == null || startingRun.rootNodeId == null
                    ? {}
                    : {
                        attemptId: startingRun.activeAttemptId,
                        rootNodeId: startingRun.rootNodeId,
                      }),
                }),
              ),
          ),
        );
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderTurnStartError(cause)
              ? cause
              : new ProviderTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    );
    return ProviderTurnStartServiceV2.of({
      start: startWithWorkspaceReservation,
      failStartingRun: Effect.fn("ProviderTurnStartService.failStartingRun")(
        function* ({ threadId, runId, attemptId, rootNodeId }) {
          const projection = yield* projectionStore.getTurnStartContext(threadId, runId);
          const run = projection.runs.find((candidate) => candidate.id === runId);
          if (
            run === undefined ||
            run.status !== "starting" ||
            run.activeAttemptId !== attemptId ||
            run.rootNodeId !== rootNodeId
          )
            return;
          const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
          const attempt = projection.attempts.find(
            (candidate) => candidate.id === run.activeAttemptId,
          );
          if (rootNode === undefined || attempt === undefined) {
            return yield* new ProviderTurnStartRunStateMissingError({ runId });
          }
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: "provider-turn-start-failure",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: run.providerThreadId,
            item: {
              type: "error",
              title: "Turn failed to start",
              failure: makeProviderFailure({ message: START_GAVE_UP_MESSAGE }),
            },
          });
        },
        (effect, { runId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnStartRunStateMissingError(cause)
                ? cause
                : new ProviderTurnStartError({ runId, cause }),
            ),
          ),
      ),
    });
  }),
).pipe(Layer.provide(ThreadCommandExecutor.layer));
