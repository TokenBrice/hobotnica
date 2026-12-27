import {
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ContextTransferResolution,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  latestProviderTurnForAttempt,
} from "@hobotnica/contracts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import { modelSwitchSince } from "../modelSwitch.ts";
import { contextBoundaryOrdinal } from "../contextBoundary.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  buildRunStart,
  emitRunStart,
  messageProvenanceFields,
  runContinuationFields,
  userTurnItemFields,
} from "./runStart.ts";
import {
  type NewDomainEvent,
  type RunEventScope,
  appendEffects,
  handoffTurnItem,
  makeRunRootScope,
  mapAdapterError,
  providerTurnStartEffect,
  serverTurnItemFields,
  sessionDetachment,
  threadSelectionEvent,
  unloadedProviderThread,
  workspacePreparationTurnItem,
} from "./runTransition.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import {
  readForkHistoryItems,
  visibleConversationItems,
  visibleDeltaRunOrdinals,
} from "../ContextHandoffService.ts";
import { notificationTurnItem } from "@hobotnica/provider-core/server/notification";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { OrchestratorDispatchError, OrchestratorProjectionError, reject } from "./errors.ts";
import {
  FRESH_CONTEXT_DETACH_REASON,
  type OrchestratorDispatchCommand,
  consumedProviderHandoffTransfer,
  contextSourcePointForRun,
  forkTransferSupersededEvent,
  isHandoffSourceRun,
  lastDeliveredRunForProviderThread,
  nextRunOrdinal,
  pendingForkTransferForThread,
  providerThreadForRun,
  rootProviderThreadsForProvider,
  sessionsReleasedByFreshContext,
  uniqueSessions,
  wakeWorkStartedAt,
} from "./helpers.ts";
import type { OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { QueuedRuns } from "./queuedRuns.ts";

type MessageRunStartDeps = OrchestratorServices & OrchestratorCore & QueuedRuns;
type MessageCommand = Extract<OrchestratorDispatchCommand, { readonly type: "message.dispatch" }>;

interface MessageRunStartInput {
  readonly command: MessageCommand;
  readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
  readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly dispatchMode: Exclude<
    MessageCommand["dispatchMode"],
    { readonly type: "steer_active" | "restart_active" }
  >;
  readonly modelSelection: ModelSelection;
  readonly dispatchText: string;
  readonly followsThreadSelection: boolean;
  readonly delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"];
  readonly notification: OrchestrationV2ConversationMessage["notification"];
  readonly freshContext: boolean;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly continuedTaskId: OrchestrationV2Run["delegatedTaskId"];
  readonly quotaSwitch: Extract<
    OrchestrationV2InternalCommand,
    { readonly type: "message.dispatch" }
  >["quotaSwitch"];
  readonly quotaRunFields: Pick<
    OrchestrationV2Run,
    "quotaRecovery" | "quotaSwitch" | "requiredQuotaPolicy"
  >;
  readonly capRunFields: Pick<
    OrchestrationV2Run,
    "turnLimitContinuationOfRunId" | "requiredNativeSessionId" | "turnLimitContinuationModes"
  >;
  readonly maintenance: Pick<
    OrchestrationV2Run,
    "maintenanceExpiresAt" | "requiredNativeSessionId"
  >;
  readonly output: Pick<OrchestrationV2Run, "outputSchema">;
  readonly completeSourcePlan: (
    occurredAt: DateTime.Utc,
  ) => Effect.Effect<unknown, OrchestratorDispatchError>;
}

export const makeMessageRunStart = (ctx: MessageRunStartDeps) => {
  const {
    commandPolicy,
    contextHandoffService,
    emit,
    idAllocator,
    mapDispatchError,
    nextTurnItemOrdinal,
    notificationTasks,
    projectionStore,
    providerAdapters,
    providerSessionIdFor,
    providerSwitchService,
    readSideChatItems,
    readInheritedSideChatItems,
    readSwitchHandoffItems,
    prepareSwitchHandoff,
    runBinding,
    sessionHasBackgroundWork,
  } = ctx;

  const startMessageRun = Effect.fnUntraced(function* ({
    command,
    events,
    effects,
    projection,
    dispatchMode,
    modelSelection,
    dispatchText,
    followsThreadSelection,
    delegatedCompletion,
    notification,
    freshContext,
    activeProviderThread,
    continuedTaskId,
    quotaSwitch,
    quotaRunFields,
    capRunFields,
    maintenance,
    output,
    completeSourcePlan,
  }: MessageRunStartInput) {
    // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
    const supersedesForkTransfer = freshContext && command.scheduledTaskId === undefined;
    const forkTransfer = supersedesForkTransfer
      ? undefined
      : pendingForkTransferForThread(projection);
    // Delegated context is prepared at provider start so worktree prep and retries revalidate it.
    const pendingForkTransfer =
      forkTransfer?.mode === "delegated_portable" ? undefined : forkTransfer;
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    if (
      !modelSelectionsEqual(projection.thread.modelSelection, modelSelection) ||
      projection.thread.providerInstanceId !== modelSelection.instanceId
    ) {
      const selection = threadSelectionEvent({ thread: projection.thread, modelSelection, now });
      yield* emitEvent({
        ...selection,
        payload: {
          ...selection.payload,
          ...(quotaSwitch === undefined ? {} : { limitRecovery: null }),
        },
      });
    }
    if (freshContext && pendingForkTransfer !== undefined) {
      return yield* reject(
        command,
        "busy",
        "A fresh session can't start while a fork is still being applied.",
      );
    }
    const ordinal = nextRunOrdinal(projection);
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
    const latestHandoffRun = projection.runs.findLast(isHandoffSourceRun);
    const isProviderSwitch =
      activeProviderThread !== undefined &&
      activeProviderThread.providerInstanceId !== modelSelection.instanceId;
    // Account overlays share native history. Selection commands may already
    // have updated the app thread, so classify against the native thread's owner.
    const providerSwitchPlan = isProviderSwitch
      ? yield* providerSwitchService
          .plan({
            projection: {
              ...projection,
              thread: {
                ...projection.thread,
                ...(quotaSwitch === undefined
                  ? {}
                  : { activeProviderThreadId: activeProviderThread.id }),
                modelSelection: {
                  ...projection.thread.modelSelection,
                  instanceId: activeProviderThread.providerInstanceId,
                },
              },
            },
            targetModelSelection: modelSelection,
          })
          .pipe(mapDispatchError(command))
      : null;
    if (quotaSwitch !== undefined && providerSwitchPlan?.transition.type === "reject") {
      return yield* reject(command, "invalid", providerSwitchPlan.transition.reason);
    }
    const canResumeAcrossInstances =
      !freshContext &&
      isProviderSwitch &&
      activeProviderThread.nativeThreadRef !== null &&
      providerSwitchPlan?.transition.type === "restart_and_resume";
    const releasableSessions = uniqueSessions([
      ...projection.providerSessions.filter(
        (session) =>
          providerSwitchPlan?.releaseProviderSessionIds.includes(session.id) &&
          session.status !== "stopped" &&
          session.status !== "error",
      ),
      ...(freshContext ? sessionsReleasedByFreshContext(projection, activeProviderThread) : []),
    ]);
    const sessionsToDetach: Array<OrchestrationV2ProviderSession> = [];
    for (const detaching of releasableSessions) {
      if (yield* sessionHasBackgroundWork(detaching, projection.providerThreads)) {
        // A schedule has nobody to wait or press Stop; like a queued fresh start, leave it running.
        if (freshContext && command.scheduledTaskId !== undefined) continue;
        return yield* reject(
          command,
          "busy",
          freshContext
            ? "The current session is still running background agents or commands, and a fresh session would end them. Wait for them to finish, or press Stop, then send the message again."
            : "The previous provider is still running background agents or commands, and switching would end them. Wait for them to finish, or press Stop, then send the message again.",
        );
      }
      sessionsToDetach.push(detaching);
    }

    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const scope: RunEventScope = {
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
    };
    const targetAdapter = providerAdapters
      .get(modelSelection.instanceId)
      .pipe(mapAdapterError(command.commandId, modelSelection.instanceId));
    const deferStart = dispatchMode.type === "defer_start";
    // `prepared-run.release` creates a deferred run's scope and starts its turn once the
    // workspace is ready.
    const rootScope = (providerThreadId: ProviderThreadId, fallbackCwd: string) =>
      deferStart
        ? Effect.succeed(null)
        : makeRunRootScope(ctx, {
            thread: projection.thread,
            modelSelection,
            runId,
            rootNodeId,
            providerThreadId,
            fallbackCwd,
            now,
          }).pipe(mapDispatchError(command));

    /** Records the run with its prompt, detaches replaced sessions and starts the turn. */
    const recordRun = Effect.fnUntraced(function* (input: {
      readonly driver: OrchestrationV2ProviderThread["driver"];
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointScope: OrchestrationV2CheckpointScope | null;
      readonly contextHandoffId: OrchestrationV2Run["contextHandoffId"];
      readonly promptOrdinal: number;
      readonly modelSwitch: ReturnType<typeof modelSwitchSince>;
      readonly beforeMessage?: ReadonlyArray<NewDomainEvent>;
      readonly beforePrompt?: ReadonlyArray<NewDomainEvent>;
      readonly afterPrompt?: ReadonlyArray<NewDomainEvent>;
      readonly detach: ReadonlyArray<OrchestrationV2ProviderSession>;
      readonly detachReason: string;
    }) {
      const { providerThreadId, checkpointScope } = input;
      const owner = { ...scope, providerThreadId };
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: deferStart ? "preparing" : "starting",
        queuePosition: null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        contextHandoffId: input.contextHandoffId,
        ...runContinuationFields(command),
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
          ? { workspacePreparation: dispatchMode.workspaceStrategy }
          : {}),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...quotaRunFields,
        ...capRunFields,
        ...(yield* runBinding(projection.thread, modelSelection.instanceId)),
        ...maintenance,
        ...wakeWorkStartedAt(projection, command),
        ...(freshContext ? { freshContext: true } : {}),
        ...output,
      };
      const { attempt, rootNode, message } = buildRunStart({
        command,
        runId,
        attemptId,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId,
        checkpointScopeId: checkpointScope?.id ?? null,
        text: dispatchText,
        followsThreadSelection,
        delegatedCompletion,
        notification,
        now,
      });
      const promptItem: OrchestrationV2TurnItem = {
        ...messageProvenanceFields(command),
        ...serverTurnItemFields(owner, now),
        id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        ordinal: input.promptOrdinal,
        status: "completed",
        title: null,
        ...userTurnItemFields({ command, text: dispatchText }),
        ...(freshContext ? { freshContext: true } : {}),
        ...input.modelSwitch,
      };
      yield* emitEvent({ ...scope, type: "run.created", payload: run });
      yield* completeSourcePlan(now);
      const supersededForkTransfer = supersedesForkTransfer
        ? pendingForkTransferForThread(projection)
        : undefined;
      if (supersededForkTransfer !== undefined) {
        yield* emitEvent(
          forkTransferSupersededEvent(
            supersededForkTransfer,
            runId,
            modelSelection.instanceId,
            now,
          ),
        );
      }
      yield* emitRunStart(emitEvent, { attempt, rootNode, checkpointScope, now });
      yield* Effect.forEach(input.beforeMessage ?? [], emitEvent, { discard: true });
      yield* emitEvent({ ...scope, type: "message.updated", payload: message });
      yield* Effect.forEach(input.beforePrompt ?? [], emitEvent, { discard: true });
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: notificationTurnItem(
          promptItem,
          message,
          yield* notificationTasks(command.threadId, message, projection.subagents),
        ),
      });
      if (deferStart) {
        yield* emitEvent({
          ...scope,
          type: "turn-item.updated",
          payload: workspacePreparationTurnItem({
            idAllocator,
            driver: input.driver,
            owner,
            ordinal: promptItem.ordinal + 1,
            now,
          }),
        });
      }
      yield* Effect.forEach(input.afterPrompt ?? [], emitEvent, { discard: true });
      for (const session of input.detach) {
        const { event, effect } = sessionDetachment({
          commandId: command.commandId,
          threadId: command.threadId,
          session,
          reason: input.detachReason,
          now,
        });
        yield* emitEvent(event);
        yield* appendEffects(effects, effect);
      }
      if (!deferStart) yield* appendEffects(effects, providerTurnStartEffect(command, runId));
    });

    if (pendingForkTransfer === undefined && (!isProviderSwitch || freshContext)) {
      const reusableProviderThread = freshContext ? undefined : activeProviderThread;
      const adapter = yield* targetAdapter;
      const providerSessionId =
        reusableProviderThread?.providerSessionId ??
        (yield* mapDispatchError(command)(
          providerSessionIdFor({
            adapter,
            providerInstanceId: modelSelection.instanceId,
            threadId: command.threadId,
          }),
        ));
      const providerThread: OrchestrationV2ProviderThread =
        reusableProviderThread === undefined
          ? unloadedProviderThread({
              idAllocator,
              driver: adapter.driver,
              reservation: runId,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId,
              threadId: command.threadId,
              runOrdinal: ordinal,
              now,
            })
          : {
              ...reusableProviderThread,
              providerSessionId,
              lastRunOrdinal: ordinal,
              updatedAt: now,
            };
      const checkpointScope = yield* rootScope(
        providerThread.id,
        projection.thread.worktreePath ?? process.cwd(),
      );
      const promptOrdinal = yield* nextTurnItemOrdinal(projection);
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: adapter.driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerThread,
      });
      yield* recordRun({
        driver: adapter.driver,
        providerThreadId: providerThread.id,
        checkpointScope,
        contextHandoffId: null,
        promptOrdinal,
        modelSwitch: modelSwitchSince(projection, modelSelection),
        detach: sessionsToDetach.filter((session) => session.id !== providerSessionId),
        detachReason: FRESH_CONTEXT_DETACH_REASON,
      });
      return;
    }
    const sourceProjection =
      pendingForkTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(pendingForkTransfer.sourceThreadId, [
              "runs",
              "attempts",
              "providerThreads",
              "providerTurns",
            ])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: pendingForkTransfer.sourceThreadId,
                    cause,
                  }),
              ),
            );
    const sourceRun =
      pendingForkTransfer?.sourcePoint.runId === undefined || sourceProjection === null
        ? null
        : (sourceProjection.runs.find(
            (candidate) => candidate.id === pendingForkTransfer.sourcePoint.runId,
          ) ?? null);
    const sourceProviderThread =
      sourceProjection === null || sourceRun === null
        ? undefined
        : providerThreadForRun(sourceProjection, sourceRun);
    const sourceProviderTurnId =
      sourceProjection === null || sourceRun === null || sourceRun.activeAttemptId === null
        ? undefined
        : (latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceRun.activeAttemptId)
            ?.id ??
          sourceProjection.attempts.find((candidate) => candidate.id === sourceRun.activeAttemptId)
            ?.providerTurnId ??
          undefined);
    const sideChatFork =
      pendingForkTransfer !== undefined && projection.thread.lineage.sideChat === true;
    // Opened during the parent's first turn: the digest is the whole context.
    const sideChatWithoutSource =
      sideChatFork && pendingForkTransfer.sourcePoint.runId === undefined;
    if (pendingForkTransfer !== undefined) {
      if (!sideChatWithoutSource && (sourceRun === null || sourceProviderThread === undefined)) {
        return yield* reject(
          command,
          "invalid",
          `Pending fork transfer ${pendingForkTransfer.id} has no resolvable source provider thread.`,
        );
      }
      if (pendingForkTransfer.sourceProviderInstanceId === null) {
        return yield* reject(
          command,
          "invalid",
          `Pending fork transfer ${pendingForkTransfer.id} has no source provider.`,
        );
      }
    }

    const adapter = yield* targetAdapter;
    const targetProviderThread =
      isProviderSwitch && !canResumeAcrossInstances
        ? quotaSwitch === undefined
          ? rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0]
          : undefined
        : activeProviderThread;
    const providerSessionId =
      (canResumeAcrossInstances ? undefined : targetProviderThread?.providerSessionId) ??
      (yield* mapDispatchError(command)(
        providerSessionIdFor({
          adapter,
          providerInstanceId: modelSelection.instanceId,
          threadId: command.threadId,
        }),
      ));
    const existingProviderSession = projection.providerSessions.find(
      (candidate) => candidate.id === providerSessionId,
    );

    const capabilities = yield* adapter
      .getCapabilities()
      .pipe(mapAdapterError(command.commandId, modelSelection.instanceId));
    const sourceRunsAfterFork =
      sourceProjection === null
        ? []
        : sourceProjection.runs.filter(
            (candidate) => sourceRun === null || candidate.ordinal > sourceRun.ordinal,
          );
    const forkExecution =
      pendingForkTransfer === undefined || sourceRun === null
        ? null
        : yield* mapDispatchError(command)(
            commandPolicy.decideForkExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: modelSelection.instanceId,
              capabilities,
              sameProvider:
                pendingForkTransfer.sourceProviderInstanceId === modelSelection.instanceId,
              hasStrongNativeSource: sourceProviderThread?.nativeThreadRef?.strength === "strong",
              hasNativeTurnBoundary:
                sourceProjection?.providerTurns.find((turn) => turn.id === sourceProviderTurnId)
                  ?.nativeTurnRef != null,
              sourceRunStatus: sourceRun.status,
              fromSpecificTurn: sourceRun !== null,
              sourceBusy: sourceRunsAfterFork.some(isActiveRun),
            }),
          );
    const canResolveForkNatively = forkExecution === "native_fork";
    const requiresPortableFork = forkExecution === "portable_context";

    if (canResolveForkNatively) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureNativeFork({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          fromSpecificTurn: sourceRun !== null,
        }),
      );
    }

    const ensuredProviderThread: OrchestrationV2ProviderThread =
      targetProviderThread === undefined
        ? unloadedProviderThread({
            idAllocator,
            driver: adapter.driver,
            reservation: runId,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            threadId: command.threadId,
            runOrdinal: ordinal,
            forkedFrom:
              canResolveForkNatively && sourceProviderThread !== undefined
                ? {
                    providerThreadId: sourceProviderThread.id,
                    ...(sourceProviderTurnId === undefined
                      ? {}
                      : { providerTurnId: sourceProviderTurnId }),
                  }
                : null,
            now,
          })
        : {
            ...targetProviderThread,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            updatedAt: now,
          };
    const portableForkItems =
      !requiresPortableFork || sourceProjection === null || sourceRun === null
        ? []
        : yield* readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
            projection.thread,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceProjection.thread.id, cause }),
            ),
          );
    const portableForkHandoff =
      !requiresPortableFork ||
      pendingForkTransfer === undefined ||
      sourceProjection === null ||
      sourceRun === null
        ? null
        : yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: command.threadId,
              sourceThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              fromProviderThreadIds:
                sourceProviderThread === undefined ? [] : [sourceProviderThread.id],
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: sourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, portableForkItems),
              strategy: "full_thread_summary",
              items: portableForkItems,
              runs: sourceProjection.runs,
              createdAt: now,
            })
            .pipe(mapDispatchError(command));
    // Queued messages have not reached the main thread yet.
    const sideChatParentRunIds = sourceRunsAfterFork
      .filter((run) => run.status !== "queued")
      .map((run) => run.id);
    const sideChatParentItems =
      !sideChatFork || sourceProjection === null
        ? []
        : [
            ...(sideChatWithoutSource
              ? yield* readInheritedSideChatItems(sourceProjection.thread)
              : []),
            ...(sideChatParentRunIds.length === 0
              ? []
              : visibleConversationItems(
                  sourceProjection,
                  yield* readSideChatItems(sourceProjection.thread.id, sideChatParentRunIds),
                )),
          ];
    // The framing note goes in even when the parent has no activity after the fork point.
    const sideChatContextHandoff =
      !sideChatFork || pendingForkTransfer === undefined || sourceProjection === null
        ? null
        : yield* contextHandoffService
            .prepareSideChatContext({
              threadId: command.threadId,
              parentThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId:
                pendingForkTransfer.sourceProviderInstanceId ?? modelSelection.instanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, sideChatParentItems),
              parentItems: sideChatParentItems,
              createdAt: now,
            })
            .pipe(mapDispatchError(command));
    const targetLastCompletedRun =
      targetProviderThread === undefined
        ? undefined
        : lastDeliveredRunForProviderThread(projection, targetProviderThread.id);
    const providerSwitchCoveredRuns =
      !isProviderSwitch || canResumeAcrossInstances || latestHandoffRun === undefined
        ? []
        : projection.runs.filter(
            (run) =>
              isHandoffSourceRun(run) &&
              run.ordinal >= contextBoundary &&
              run.ordinal > (targetLastCompletedRun?.ordinal ?? 0) &&
              run.ordinal <= latestHandoffRun.ordinal,
          );
    const providerSwitchNeedsFullContext =
      targetProviderThread === undefined || targetProviderThread.nativeThreadRef === null;
    const providerSwitchItems =
      providerSwitchCoveredRuns.length === 0
        ? []
        : yield* readSwitchHandoffItems(projection, {
            coveredRuns: providerSwitchCoveredRuns,
            needsFullContext: providerSwitchNeedsFullContext,
            contextBoundary,
          });
    const providerSwitchTransferId =
      providerSwitchCoveredRuns.length === 0 || latestHandoffRun === undefined
        ? null
        : yield* mapDispatchError(command)(
            idAllocator.allocate.contextTransfer({
              sourceThreadId: command.threadId,
              targetThreadId: command.threadId,
              type: "provider_handoff",
            }),
          );
    if (providerSwitchTransferId !== null) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureContextHandoff({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          strategy: providerSwitchNeedsFullContext ? "full_thread_summary" : "delta_context",
        }),
      );
    }
    const providerSwitchHandoff =
      providerSwitchTransferId === null || latestHandoffRun === undefined
        ? null
        : yield* prepareSwitchHandoff({
            threadId: command.threadId,
            targetRunId: runId,
            transferId: providerSwitchTransferId,
            sourceRun: latestHandoffRun,
            targetProviderThreadId: ensuredProviderThread.id,
            targetProviderInstanceId: modelSelection.instanceId,
            coveredRuns: providerSwitchCoveredRuns,
            runs: projection.runs,
            needsFullContext: providerSwitchNeedsFullContext,
            items: providerSwitchItems,
            now,
          }).pipe(mapDispatchError(command));
    const providerThread: OrchestrationV2ProviderThread = {
      ...ensuredProviderThread,
      status: ensuredProviderThread.status === "error" ? "error" : "active",
      firstRunOrdinal: ensuredProviderThread.firstRunOrdinal ?? ordinal,
      lastRunOrdinal: ordinal,
      handoffIds: [
        ...ensuredProviderThread.handoffIds,
        ...[portableForkHandoff, sideChatContextHandoff, providerSwitchHandoff].flatMap((handoff) =>
          handoff === null ? [] : [handoff.id],
        ),
      ],
      updatedAt: now,
    };

    const checkpointScope = yield* rootScope(
      providerThread.id,
      existingProviderSession?.cwd ?? projection.thread.worktreePath ?? process.cwd(),
    );
    const contextHandoffId = portableForkHandoff?.id ?? providerSwitchHandoff?.id ?? null;
    const owner = { ...scope, providerThreadId: providerThread.id };
    // A side chat's "Context from" divider already marks its copied context.
    const activeHandoff = (sideChatFork ? null : portableForkHandoff) ?? providerSwitchHandoff;
    const handoffSourceRuns =
      portableForkHandoff === null
        ? providerSwitchCoveredRuns
        : sourceRun === null
          ? []
          : [sourceRun];
    const nativeForkResolution: OrchestrationV2ContextTransferResolution | null =
      !canResolveForkNatively || providerThread.nativeThreadRef === null
        ? null
        : {
            strategy: "native_fork",
            providerThreadRef: providerThread.nativeThreadRef,
          };
    const portableForkContext =
      portableForkHandoff ?? (sideChatWithoutSource ? sideChatContextHandoff : null);
    const portableForkResolution: OrchestrationV2ContextTransferResolution | null =
      pendingForkTransfer === undefined || portableForkContext === null
        ? null
        : {
            strategy: "portable_context",
            contextHandoffId: portableForkContext.id,
          };
    const transferScope = {
      threadId: command.threadId,
      runId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
    };
    const forkTransferEvent = (
      transfer: OrchestrationV2ContextTransfer,
      progress: Pick<OrchestrationV2ContextTransfer, "status" | "resolution"> &
        Partial<Pick<OrchestrationV2ContextTransfer, "consumedAt">>,
    ) => ({
      ...transferScope,
      type: "context-transfer.updated" as const,
      payload: {
        ...transfer,
        targetProviderInstanceId: modelSelection.instanceId,
        targetRunId: runId,
        error: null,
        updatedAt: now,
        ...progress,
      },
    });

    if (pendingForkTransfer !== undefined && canResolveForkNatively) {
      yield* emitEvent(
        forkTransferEvent(pendingForkTransfer, { status: "pending", resolution: null }),
      );
    }
    if (pendingForkTransfer !== undefined && portableForkResolution !== null) {
      yield* emitEvent(
        forkTransferEvent(pendingForkTransfer, {
          status: "resolved_portable",
          resolution: portableForkResolution,
        }),
      );
    }
    yield* emitEvent({
      type: "provider-thread.updated",
      threadId: command.threadId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: providerThread,
    });
    for (const handoff of [portableForkHandoff, sideChatContextHandoff]) {
      if (handoff === null) continue;
      yield* emitEvent({ ...transferScope, type: "context-handoff.updated", payload: handoff });
    }
    if (
      providerSwitchTransferId !== null &&
      providerSwitchHandoff !== null &&
      latestHandoffRun !== undefined
    ) {
      yield* emitEvent({
        ...transferScope,
        type: "context-transfer.created",
        payload: consumedProviderHandoffTransfer(
          {
            id: providerSwitchTransferId,
            sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
            basePoint:
              targetLastCompletedRun === undefined
                ? null
                : contextSourcePointForRun(projection, targetLastCompletedRun),
            sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
            targetProviderInstanceId: modelSelection.instanceId,
            targetRunId: runId,
            createdBy: command.createdBy,
          },
          command.threadId,
          providerSwitchHandoff.id,
          providerSwitchHandoff.strategy === "full_thread_summary",
          now,
        ),
      });
      yield* emitEvent({
        ...transferScope,
        type: "context-handoff.updated",
        payload: providerSwitchHandoff,
      });
    }
    const forkResolution = nativeForkResolution ?? portableForkResolution;
    yield* recordRun({
      driver: adapter.driver,
      providerThreadId: providerThread.id,
      checkpointScope,
      contextHandoffId,
      promptOrdinal: ordinal * 100,
      modelSwitch:
        contextHandoffId === null
          ? modelSwitchSince(
              projection,
              modelSelection,
              // Side chats do not show the parent's runs.
              sideChatFork ? undefined : sourceRun?.modelSelection,
            )
          : {},
      beforeMessage:
        activeHandoff === null
          ? []
          : [
              {
                ...scope,
                type: "turn-item.updated",
                payload: handoffTurnItem({
                  idAllocator,
                  owner,
                  handoff: activeHandoff,
                  coveredRuns: handoffSourceRuns,
                  target: modelSelection,
                  title: portableForkHandoff !== null ? "Fork context" : "Provider handoff",
                  ordinal: ordinal * 100 - 1,
                  now,
                }),
              },
            ],
      beforePrompt:
        quotaSwitch === undefined
          ? []
          : [
              {
                ...scope,
                type: "turn-item.updated",
                payload: {
                  ...serverTurnItemFields(owner, now),
                  id: idAllocator.derive.runSignalTurnItem({ runId, signal: "quota-switch" }),
                  ordinal: 0,
                  status: "completed",
                  title: "Quota failover",
                  type: "system_notice",
                  message: `Switched from ${projection.thread.modelSelection.instanceId} to ${modelSelection.instanceId} after a quota limit.`,
                },
              },
            ],
      afterPrompt:
        pendingForkTransfer === undefined || forkResolution === null
          ? []
          : [
              forkTransferEvent(pendingForkTransfer, {
                status: "consumed",
                resolution: forkResolution,
                consumedAt: now,
              }),
            ],
      detach: sessionsToDetach,
      detachReason: canResumeAcrossInstances
        ? "Provider account changed; continuing the native thread."
        : "Provider or model selection changed.",
    });
  });

  return startMessageRun;
};
