import { decodeDelegatedTaskRow, lifecycleBlocksRestart } from "./delegatedTaskReducer.ts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  runRanAfter,
  usageLimitBlockedRun,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  latestProviderTurnForAttempt,
  parseGoalCommand,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  RunId,
} from "@hobotnica/contracts";
import { outputRequestProblem } from "../runOutput.ts";
import { isSlashCommand } from "@hobotnica/shared/composerTrigger";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { resolveRuntimeCwd } from "../RuntimePolicy.ts";
import { makeRootRunScope } from "../RunScope.ts";
import { buildRunStart, emitRunStart, runContinuationFields } from "./runStart.ts";
import {
  goalCommandStopsActiveRun,
  isActiveRun,
  isNativeMaintenanceCommand,
  providerSwitchWaitsForTurn,
  providerTurnCapabilities,
  resolveMessageDispatch,
  resolveMessageDispatchIntent,
} from "../CommandPolicy.ts";
import {
  cancelledBeforeStart,
  continuationFailedBeforePrompt,
  isRestartContinuationSource,
} from "../RestartBackgroundNote.ts";
import {
  isBufferedProviderNotification,
  isUndeliveredMailboxSteer,
} from "../NotificationMailbox.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { applyToProjection, projectionLastErrorClass } from "../ProjectionStore.ts";
import { resolveQuotaBucketKeys } from "../QuotaRoutingService.ts";
import { idleCompactionWindow } from "../IdleCompaction.ts";
import { reject } from "./errors.ts";
import {
  type OrchestratorDispatchCommand,
  coalescePullRequestWatchWakes,
  currentMonitorPullRequestStamps,
  currentPullRequestWatchWakeMessage,
  delegatedCompletionWakeDetail,
  dispatchProviderThread,
  followsCurrentConversation,
  hasTitleSetBeforeFirstMessage,
  isLiveRun,
  isPullRequestWatchNotice,
  isStalePullRequestWatchMessage,
  delegatedTaskOwnsRun,
  monitorPullRequestStamps,
  nextQueuedRun,
  nextRunOrdinal,
  pendingMergeBackTransfersForThread,
  pendingThreadTitleGenerationEffect,
  pullRequestWatchStampsOverlap,
  queueTailModelSelection,
  rootProviderThreadsForProvider,
  usageLimitHoldsQueue,
  worktreeSetupPending,
} from "./helpers.ts";
import { queuedRunsInDeliveryOrder } from "../QueuedRunOrder.ts";
import type { OrchestratorServices, ReceiptDispatch } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { CompletionDelivery } from "./completionDelivery.ts";
import type { QueuedRuns } from "./queuedRuns.ts";
import type { RunControl } from "./runControl.ts";
import { makeMessageAdmission } from "./messageAdmission.ts";
import { makeMessageRunStart } from "./messageRunStart.ts";
import {
  ensureSteeringMessage,
  limitForbidsParkedSteer,
  makeMessageSteering,
  turnStartedModes,
} from "./messageSteering.ts";
import { makeQueuedMessageCommands } from "./queuedMessageCommands.ts";

type MessageDispatchDeps = OrchestratorServices &
  ReceiptDispatch &
  OrchestratorCore &
  CompletionDelivery &
  QueuedRuns &
  RunControl;

/** Message dispatch, steering and queued message commands. */
export const makeMessageDispatch = (ctx: MessageDispatchDeps) => {
  const {
    commandPolicy,
    effectOutbox,
    emit,
    ensureGoalCommandSupported,
    getProjectionWithPendingEvents,
    goalDriverFor,
    idAllocator,
    isStaleTaskWake,
    mapDispatchError,
    projectionStore,
    providerAdapters,
    providerSessions,
    quotaProviders,
    runBinding,
    runtimePolicy,
    serverSettings,
    stopReachedRun,
    stopRunForQueuedCommand,
    taskTimeouts,
  } = ctx;
  const startMessageRun = makeMessageRunStart(ctx);
  const { dispatchSteerIntoRun } = makeMessageSteering(ctx);
  const {
    backgroundSubagentOutlivesRun,
    dispatchRunOutputSubmit,
    hasOutstandingDelegationBarrier,
    limitRecoveryParentIsOpen,
    quotaSwitchCandidates,
    refuseNativeSubagentMessage,
    releaseDelegatedBinding,
  } = makeMessageAdmission(ctx);
  const { dispatchQueuedMessagePromoteToSteer, dispatchQueuedRunEdit, dispatchQueuedRunReorder } =
    makeQueuedMessageCommands(ctx, dispatchSteerIntoRun);

  const dispatchMessage = Effect.fn("Orchestrator.dispatchMessage")(function* (
    command: Extract<OrchestratorDispatchCommand, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    initialTaskId?: NodeId,
    answeredRunId?: RunId,
  ) {
    const capContinuation =
      "turnLimitContinuation" in command ? command.turnLimitContinuation : undefined;
    const quotaSwitch = "quotaSwitch" in command ? command.quotaSwitch : undefined;
    const drainHeld =
      command.delegatedCompletion === undefined &&
      command.creationSource !== "provider" &&
      !(command.creationSource === "server" && command.messageId.startsWith("async-answer:")) &&
      (yield* effectOutbox.draining.pipe(mapDispatchError(command)));
    const capRunFields =
      capContinuation === undefined
        ? {}
        : {
            turnLimitContinuationOfRunId: capContinuation.sourceRunId,
            requiredNativeSessionId: capContinuation.requiredNativeSessionId,
            turnLimitContinuationModes: capContinuation.startedModes,
          };
    const source = command.idleCompactionSource;
    const maintenance =
      source === undefined
        ? {}
        : {
            maintenanceExpiresAt: source.promptCacheExpiresAt,
            requiredNativeSessionId: source.nativeSessionId,
          };
    // A compacted thread reads every run, but attempts, nodes, messages, provider turns and prompts
    // only for its recent runs and the runs this command names. An idle compaction reads in full:
    // its busy check below looks for a delegated result's message under any old run.
    let projection = yield* getProjectionWithPendingEvents(
      command.threadId,
      events,
      command.idleCompaction === undefined
        ? {
            keepRunIds: [
              command.manualContinuationOfRunId,
              command.restartContinuationOfRunId,
              command.usageLimitContinuationOfRunId,
              command.steerFollowUpOfRunId,
              command.delegatedCompletion?.parentRunId,
              capContinuation?.sourceRunId,
              answeredRunId,
              ...(command.dispatchMode.type === "steer_active" ||
              command.dispatchMode.type === "restart_active"
                ? [command.dispatchMode.targetRunId]
                : []),
            ].flatMap((runId) => (runId === undefined ? [] : [runId])),
            keepMessageId: command.messageId,
          }
        : undefined,
    );
    if (projection.thread.worktreeCleanupState !== undefined) {
      return yield* reject(command, "busy", "This thread's worktree is fenced for cleanup.");
    }
    if (
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      (projection.thread.workspaceAccess !== undefined ||
        projection.thread.delegatedAdmissionLimit !== undefined)
    ) {
      projection = {
        ...projection,
        thread: yield* releaseDelegatedBinding(command, projection.thread, events),
      };
    }
    if (command.steerFollowUpOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
      if (
        source === undefined ||
        command.dispatchMode.type !== "queue_after_active" ||
        !projection.messages.some(
          (message) => message.id === command.messageId && message.runId === source.id,
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        (yield* stopReachedRun(command, command.threadId, source.id))
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
    }
    const cancelStaleSteeredNotification = (now: DateTime.Utc) => {
      const existingTurnItemId = idAllocator.derive.userTurnItem({ messageId: command.messageId });
      const existingNotice = projection.turnItems.find(
        (item) =>
          item.type === "notification" &&
          item.id === existingTurnItemId &&
          (item.status === "pending" || item.status === "completed"),
      );
      if (existingNotice === undefined) return Effect.void;
      return emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        ...(existingNotice.runId === null ? {} : { runId: existingNotice.runId }),
        ...(existingNotice.nodeId === null ? {} : { nodeId: existingNotice.nodeId }),
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: { ...existingNotice, status: "cancelled", completedAt: now, updatedAt: now },
      }).pipe(Effect.asVoid);
    };
    if (yield* isStaleTaskWake(projection, command.messageId, command.notification)) {
      const now = yield* DateTime.now;
      if (
        command.steerFollowUpOfRunId !== undefined ||
        command.steerFollowUpAfterRunOrdinal !== undefined
      ) {
        yield* cancelStaleSteeredNotification(now);
      }
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
      return;
    }
    const pullRequestWatchNotice = isPullRequestWatchNotice(command);
    // A steered PR watch wake that fell back to follow-up dispatch may have gone stale while
    // the turn was ending; drop it instead of waking the thread with outdated news.
    if (
      pullRequestWatchNotice &&
      command.steerFollowUpAfterRunOrdinal !== undefined &&
      isStalePullRequestWatchMessage(projection, command)
    ) {
      const now = yield* DateTime.now;
      yield* cancelStaleSteeredNotification(now);
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
      return;
    }
    const activeProviderInstanceId = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    )?.providerInstanceId;
    // Another provider is handed what ran since it last saw the thread, which can be older than
    // the compaction, so a provider switch reads the whole history.
    if (
      activeProviderInstanceId !== undefined &&
      activeProviderInstanceId !==
        (command.modelSelection ?? projection.thread.modelSelection).instanceId
    ) {
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    if (command.manualContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
      const limited = latestRootProviderFailure(source ?? null, projection.turnItems);
      if (
        command.dispatchMode.type !== "start_immediately" ||
        source === undefined ||
        (source.status !== "interrupted" &&
          !(source.status === "failed" && limited?.class === "usage_limit")) ||
        latestExecutedRun(projection.runs)?.id !== source.id ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* reject(
          command,
          "invalid",
          "This thread can no longer be resumed from that run.",
        );
      }
    }
    if (command.usageLimitContinuationOfRunId !== undefined && quotaSwitch === undefined) {
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const failure = latestRootProviderFailure(run, projection.turnItems);
      const recovery = projection.thread.limitRecovery;
      const now = yield* DateTime.now;
      if (
        run?.id !== command.usageLimitContinuationOfRunId ||
        failure?.class !== "usage_limit" ||
        projectionLastErrorClass(projection) !== "usage_limit" ||
        !recovery?.autoResume ||
        recovery.requestId !== command.usageLimitRecoveryRequestId ||
        recovery.runId !== run.id ||
        recovery.resetAt !== failure.resetAt ||
        Date.parse(recovery.resetAt) > DateTime.toEpochMillis(now) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.settledOverride === "settled" ||
        projection.thread.providerInstanceId !== run.providerInstanceId ||
        projection.runs.some(
          (candidate) =>
            candidate.status === "queued" && candidate.usageLimitContinuationOfRunId === run.id,
        ) ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        !(yield* limitRecoveryParentIsOpen(projection.thread))
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: projection.thread,
        });
        return;
      }
    }

    if (command.restartContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.restartContinuationOfRunId);
      const owningParentThreadId =
        projection.thread.lineage.relationshipToParent === "subagent"
          ? projection.thread.lineage.parentThreadId
          : null;
      const owningTaskId =
        source?.delegatedTaskId ??
        (projection.thread.forkedFrom?.type === "node"
          ? projection.thread.forkedFrom.nodeId
          : undefined);
      const owningTaskBlocked =
        source === undefined || owningParentThreadId === null || owningTaskId === undefined
          ? false
          : yield* Effect.gen(function* () {
              const { subagents } = yield* projectionStore.getThreadRecords(
                owningParentThreadId,
                ["subagents"],
                { subagentIds: [owningTaskId] },
              );
              const task = subagents.find((candidate) => candidate.id === owningTaskId);
              if (task?.origin !== "app_owned") return false;
              const ownsRun = delegatedTaskOwnsRun(task, source, projection.runs);
              return lifecycleBlocksRestart(decodeDelegatedTaskRow(task), {
                ownsRun,
                sourceRunId: source.id,
                timeoutClaimed: ownsRun && (yield* taskTimeouts.isClaimed(owningTaskId)),
              });
            }).pipe(mapDispatchError(command));
      if (
        !source ||
        !(
          isRestartContinuationSource(source, projection.providerTurns) ||
          continuationFailedBeforePrompt(source, projection.providerTurns)
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.providerInstanceId !== source.providerInstanceId ||
        (source.requiredNativeSessionId !== undefined &&
          (capContinuation?.requiredNativeSessionId !== source.requiredNativeSessionId ||
            capContinuation.sourceRunId !== source.turnLimitContinuationOfRunId ||
            capContinuation.taskId !== source.delegatedTaskId)) ||
        projection.runs.some(
          (run) =>
            run.id !== source.id &&
            run.status !== "queued" &&
            !cancelledBeforeStart(run) &&
            runRanAfter(run, source),
        ) ||
        owningTaskBlocked ||
        (yield* stopReachedRun(command, command.threadId, source.id))
      ) {
        // Preserve the current row so stale automatic deliveries receive an
        // accepted receipt without changing work or repeatedly retrying.
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
    }

    if (source !== undefined) {
      if (yield* hasOutstandingDelegationBarrier(command.threadId)) return;
      const settings = yield* serverSettings.getSettings.pipe(mapDispatchError(command));
      const { projectId, providerInstanceId } = projection.thread;
      if (
        resolveIdleCompaction(settings, providerInstanceId) !== "beforeCacheExpires" ||
        !resolveProjectProviderInstanceEnabled(settings, projectId, providerInstanceId)
      )
        return;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const current = idleCompactionWindow(projection, nowMs);
      if (
        current === null ||
        nowMs < current.startMs ||
        current.runId !== source.runId ||
        current.providerThreadId !== source.providerThreadId ||
        current.providerSessionId !== source.providerSessionId ||
        current.nativeSessionId !== source.nativeSessionId ||
        current.providerTurnId !== source.providerTurnId ||
        current.usageSampleUpdatedAt !== source.usageSampleUpdatedAt ||
        current.promptCacheExpiresAt !== source.promptCacheExpiresAt ||
        current.quotaSelectionRevision !== source.quotaSelectionRevision
      )
        return;
    }

    // The service checked idleness before this command; a run or a delegated result that landed
    // since makes the thread busy, and that turn refreshes the cache anyway.
    if (
      command.idleCompaction === "beforeCacheExpires" &&
      projection.runs.some(
        (run) =>
          run.status === "queued" ||
          isActiveRun(run) ||
          (run.delegatedCompletion?.disposition === "open" &&
            run.delegatedCompletion.delivery !== null &&
            !projection.messages.some(
              (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
            )),
      )
    ) {
      if (source !== undefined) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return;
    }

    if (projection.thread.lastVisitedAt === null && !isNativeMaintenanceCommand(command)) {
      const now = yield* DateTime.now;
      // Start the read watermark before dispatch so a same-millisecond completion is unread.
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          lastVisitedAt: DateTime.subtract(now, { milliseconds: 1 }),
        },
      });
      projection = applyToProjection(projection, event);
    }

    if (projection.thread.settledOverride !== null) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        settledOverride: null,
        settledAt: null,
        unsettledAt:
          projection.thread.settledOverride === "active"
            ? (projection.thread.unsettledAt ?? null)
            : now,
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.unsettled",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      projection = applyToProjection(projection, event);
    }
    const userMessages = projection.messages.filter((message) => message.role === "user");
    // The recent runs of a compacted thread can hold only a `/compact` while an older prompt
    // exists, so when every loaded prompt is one, every user message is checked.
    const onlyMaintenanceHistory = [
      ...userMessages,
      ...projection.turnItems.flatMap((item) => (item.type === "user_message" ? [item] : [])),
    ].every(isNativeMaintenanceCommand)
      ? projectionStore
          .getThreadRecords(command.threadId, ["messages"], { messageRoles: ["user"] })
          .pipe(
            // A thread this command creates has no stored messages yet.
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed({ messages: [] }),
            }),
            Effect.map(({ messages }) => [...messages, ...userMessages]),
            Effect.map((all) => all.length > 0 && all.every(isNativeMaintenanceCommand)),
            mapDispatchError(command),
          )
      : Effect.succeed(false);
    // A thread named before its first message (for example by an MCP launch that tracks an issue)
    // keeps that name instead of a title generated from a terse prompt such as "work on this".
    const seedsUntitledThread =
      command.titleSeed !== undefined &&
      (yield* projectionStore.getMessageCount(command.threadId).pipe(mapDispatchError(command))) ===
        0 &&
      !hasTitleSetBeforeFirstMessage(projection.thread, command.titleSeed);
    if (
      !isNativeMaintenanceCommand(command) &&
      (seedsUntitledThread ||
        (command.createdBy === "user" &&
          // A draft opened by `/compact` is titled after it, so only a chosen title stays here.
          projection.thread.titleRenamed !== true &&
          (yield* onlyMaintenanceHistory)))
    ) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        title: command.titleSeed ?? projection.thread.title,
        titleRegeneration: { requestId: command.commandId, startedAt: now },
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "initial",
          messageId: command.messageId,
        }),
      ]);
      projection = applyToProjection(projection, event);
    }
    let modelSelection = command.modelSelection ?? projection.thread.modelSelection;
    // Native goal commands must not steer an existing turn.
    const parsedGoalCommand = parseGoalCommand(command);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    // A goal command keeps the run it was sent at; the goal handling below queues it.
    let dispatchMode = drainHeld
      ? { type: "queue_after_active" as const }
      : goalCommand === null
        ? resolveMessageDispatch(projection, command)
        : resolveMessageDispatchIntent(projection, command.dispatchMode, command.deliveryIntent);
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const turn = latestProviderTurnForAttempt(
        projection.providerTurns.filter((candidate) => candidate.nodeId === target?.rootNodeId),
        target?.activeAttemptId,
      );
      // The client may still show a running turn while its completion is being
      // projected. Preserve the submission as a new turn when steering is too late.
      if (
        target !== undefined &&
        (target.status === "completed" ||
          (dispatchMode.type === "restart_active" && !isActiveRun(target)) ||
          ((target.status === "running" || target.status === "waiting") &&
            turn !== undefined &&
            (turn.status === "completed" ||
              (dispatchMode.type === "restart_active" &&
                turn.status !== "pending" &&
                turn.status !== "running"))))
      ) {
        dispatchMode = { type: "start_immediately" };
      }
    }
    // Stop leaves the run reading as running until its provider stops. A plain
    // send in that window queues behind the stopped queue instead of steering
    // text the agent never receives, and like any user send it releases the
    // hold; an explicit steer still fails below.
    if (
      command.deliveryIntent === "auto" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    // An agent's automatic send must not overtake its own earlier message still queued
    // (e.g. behind /compact), or the agent receives them out of send order. A message it
    // explicitly queued as a later turn is no such barrier.
    if (
      command.deliveryIntent === "auto" &&
      command.createdBy === "agent" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      const queuedRuns = projection.runs.filter(
        (run) => run.status === "queued" && run.queueHeld !== true && run.explicitQueue !== true,
      );
      if (queuedRuns.length > 0) {
        const queuedMessages = yield* projectionStore
          .getMessagesById(
            command.threadId,
            queuedRuns.map((run) => run.userMessageId),
          )
          .pipe(mapDispatchError(command));
        if (
          [...queuedMessages.values()].some(
            (message) =>
              message.createdBy === "agent" && message.senderThreadId === command.senderThreadId,
          )
        ) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    // An explicit restart that Stop reached has only its start left, so it
    // queues behind the stopping run like any other start.
    if (
      dispatchMode.type === "restart_active" &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "start_immediately" };
    }
    const freshContext = command.freshContext === true;
    // A result is asked of one whole turn, so a send that declares one never joins a running turn.
    // A run that continues one cut short still owes that run's result.
    const continuedRunId =
      command.restartContinuationOfRunId ??
      command.usageLimitContinuationOfRunId ??
      command.manualContinuationOfRunId ??
      capContinuation?.sourceRunId;
    const continuedRun = projection.runs.find((run) => run.id === continuedRunId);
    let quotaRecovery = quotaSwitch?.recovery ?? continuedRun?.quotaRecovery;
    if (
      quotaRecovery === undefined &&
      continuedRun !== undefined &&
      command.usageLimitContinuationOfRunId !== undefined
    ) {
      const bucket =
        quotaProviders === undefined
          ? undefined
          : (yield* resolveQuotaBucketKeys(yield* quotaProviders.getProviders)).get(
              continuedRun.providerInstanceId,
            );
      quotaRecovery = {
        originalFailedRunId: continuedRun.id,
        visitedSelections: [continuedRun.modelSelection],
        visitedBuckets: bucket === undefined ? [] : [bucket],
        nextEligibleSwitchAt: 0,
      };
    }
    const quotaRunFields = {
      ...(quotaRecovery === undefined ? {} : { quotaRecovery }),
      ...(quotaSwitch === undefined ? {} : { quotaSwitch: true as const }),
      ...(quotaSwitch?.requiredPolicy === undefined
        ? {}
        : { requiredQuotaPolicy: quotaSwitch.requiredPolicy }),
    };
    // Completion wakes continue the task that was waiting for their result.
    let taskWakeSource = projection.runs.find((run) =>
      command.delegatedCompletion !== undefined
        ? run.id === command.delegatedCompletion.parentRunId
        : command.senderThreadId === command.threadId && isActiveRun(run),
    );
    const wakeNotification = command.notification;
    const owningThreadId = projection.thread.lineage.parentThreadId;
    if (
      taskWakeSource === undefined &&
      owningThreadId !== null &&
      projection.thread.lineage.relationshipToParent === "subagent" &&
      (answeredRunId !== undefined ||
        (wakeNotification !== undefined &&
          (wakeNotification.source.kind === "command" ||
            wakeNotification.source.kind === "subagent" ||
            wakeNotification.source.kind === "background_task" ||
            (wakeNotification.source.kind === "monitor" &&
              wakeNotification.outcome !== "updated" &&
              monitorPullRequestStamps(wakeNotification.source).length === 0))))
    ) {
      const source =
        answeredRunId === undefined
          ? latestExecutedRun(projection.runs)
          : projection.runs.find((run) => run.id === answeredRunId);
      if (
        source?.delegatedTaskId !== undefined &&
        (answeredRunId !== undefined || source.outputSchema !== undefined)
      ) {
        const { subagents } = yield* projectionStore
          .getThreadRecords(owningThreadId, ["subagents"], {
            subagentIds: [source.delegatedTaskId],
          })
          .pipe(mapDispatchError(command));
        if (
          subagents.some((task) => {
            if (
              task.id !== source.delegatedTaskId ||
              task.origin !== "app_owned" ||
              task.childThreadId !== command.threadId
            )
              return false;
            const lifecycle = decodeDelegatedTaskRow(task);
            return (
              lifecycle._tag === "Active" ||
              (lifecycle._tag === "Settled" &&
                lifecycle.outcome === "rolled_back" &&
                lifecycle.cancelledRunId === null)
            );
          })
        )
          taskWakeSource = source;
      }
    }
    const continuedTaskId =
      initialTaskId ??
      capContinuation?.taskId ??
      continuedRun?.delegatedTaskId ??
      taskWakeSource?.delegatedTaskId;
    const outputSchema =
      command.outputSchema ??
      continuedRun?.outputSchema ??
      (taskWakeSource?.delegatedTaskId !== undefined ? taskWakeSource.outputSchema : undefined);
    const schemaProblem =
      command.outputSchema === undefined
        ? null
        : outputRequestProblem(command.outputSchema, command);
    if (schemaProblem !== null) {
      return yield* reject(command, "invalid", schemaProblem);
    }
    const output = outputSchema === undefined ? {} : { outputSchema };
    if (
      (freshContext || command.outputSchema !== undefined) &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    let queuedRunStop:
      | { readonly runId: RunId; readonly reason: string; readonly skipsHeldQueue?: true }
      | undefined;
    if (goalCommand !== null && !drainHeld) {
      // A goal command never joins a running turn. One that starts or ends goal
      // work stops the run and goes first in the queue; the rest wait. A send
      // that asked to be queued (no delivery intent) only queues, and a run
      // that is only finishing or running background work is never stopped.
      const resolvedMode = dispatchMode;
      const target =
        resolvedMode.type === "steer_active" || resolvedMode.type === "restart_active"
          ? projection.runs.find((run) => run.id === resolvedMode.targetRunId)
          : resolvedMode.type === "queue_after_active" && command.deliveryIntent !== undefined
            ? projection.runs.findLast(isLiveRun)
            : undefined;
      if (target !== undefined) {
        const goal = projection.providerThreads.find(
          (candidate) => candidate.id === target.providerThreadId,
        )?.goal;
        const targetMessage = projection.messages.find(
          (message) => message.id === target.userMessageId,
        );
        if (
          isLiveRun(target) &&
          goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
          (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
          !(yield* stopReachedRun(command, command.threadId, target.id))
        ) {
          queuedRunStop = { runId: target.id, reason: "Stopped to apply /goal" };
        }
        dispatchMode = { type: "queue_after_active" };
      }
    }
    if (
      command.notification !== undefined &&
      (command.createdBy !== "agent" ||
        (command.creationSource !== "server" && command.creationSource !== "provider") ||
        (dispatchMode.type !== "queue_after_active" &&
          !(
            command.restartContinuationOfRunId !== undefined &&
            dispatchMode.type === "start_immediately"
          )))
    ) {
      return yield* reject(
        command,
        "invalid",
        "Notifications must be server- or provider-created queued messages.",
      );
    }
    let delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"] | undefined;
    let waveNoticeText: string | undefined;
    if (command.delegatedCompletion !== undefined) {
      const requestedCompletion = command.delegatedCompletion;
      if (
        command.createdBy !== "agent" ||
        command.creationSource !== "server" ||
        dispatchMode.type !== "queue_after_active"
      ) {
        return yield* reject(
          command,
          "invalid",
          "Delegated completion delivery must be a server-created queued message.",
        );
      }
      const parentRun = projection.runs.find(
        (candidate) => candidate.id === requestedCompletion.parentRunId,
      );
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (
        parentRun?.delegatedCompletion?.disposition !== "open" ||
        delivery === null ||
        delivery === undefined ||
        delivery.generation !== requestedCompletion.generation ||
        delivery.messageId !== command.messageId ||
        (projection.messages.some((candidate) => candidate.id === command.messageId) &&
          command.steerFollowUpOfRunId === undefined &&
          !isUndeliveredMailboxSteer(projection, command.messageId))
      ) {
        return yield* reject(
          command,
          "invalid",
          "Delegated completion delivery is no longer dispatchable.",
        );
      }
      const waveNotice = delivery.waveNotice;
      waveNoticeText = waveNotice?.text;
      delegatedCompletion = {
        parentRunId: requestedCompletion.parentRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
        ...(waveNotice === undefined ? {} : { waveNoticeId: waveNotice.id }),
      };
    }
    // A steer that switches provider needs a new turn. A provider that cannot restart its
    // turn for new input takes it after the turn, like a provider that cannot steer at all.
    // An explicit steer that Stop reached still fails below.
    if (dispatchMode.type === "steer_active" && command.modelSelection !== undefined) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        target !== undefined &&
        isActiveRun(target) &&
        target.providerInstanceId !== command.modelSelection.instanceId &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // Before the provider session starts, the adapter's capabilities stand in for its own.
        const turns =
          providerTurnCapabilities(projection, target) ??
          (yield* providerAdapters.get(target.providerInstanceId).pipe(
            Effect.flatMap((adapter) => adapter.getCapabilities()),
            mapDispatchError(command),
          )).turns;
        if (providerSwitchWaitsForTurn(turns)) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    // A provider that can stop a turn but not restart it with new input runs a
    // restart as the next turn: first in the queue, with the running turn stopped.
    if (dispatchMode.type === "restart_active" && !isNativeMaintenanceCommand(command)) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const providerSessionId = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.providerSessionId;
      const turns = projection.providerSessions.find((session) => session.id === providerSessionId)
        ?.capabilities.turns;
      const targetMessage = projection.messages.find(
        (message) => message.id === target?.userMessageId,
      );
      if (
        target?.status === "running" &&
        turns !== undefined &&
        turns.supportsInterrupt &&
        turns.supportsQueuedMessages &&
        !turns.supportsSteeringByInterruptRestart &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // The restart replaces the stopped turn, so an older held queue does not hold it.
        queuedRunStop = {
          runId: target.id,
          reason: "Stopped to send a new message",
          skipsHeldQueue: true,
        };
        dispatchMode = { type: "queue_after_active" };
      }
    }
    // Steer mailbox deliveries, delegated task questions, PR watch updates, and command notices
    // into an active turn under the thread lock: queued behind a long turn or a
    // goal run, they arrive too late. Never interrupt/restart a turn for one.
    const noticeKind = command.notification?.source.kind;
    const commandNotice = noticeKind === "command" && command.creationSource === "server";
    const incomingPullRequestStamps = pullRequestWatchNotice
      ? monitorPullRequestStamps(command.notification?.source)
      : [];
    const hasEarlierQueuedPullRequestWake =
      incomingPullRequestStamps.length > 0 &&
      projection.runs.some((run) => {
        if (run.status !== "queued") return false;
        const queuedMessage = projection.messages.find((item) => item.id === run.userMessageId);
        return pullRequestWatchStampsOverlap(
          incomingPullRequestStamps,
          currentMonitorPullRequestStamps(projection, queuedMessage, incomingPullRequestStamps),
        );
      });
    let parkedPullRequestSteerRunId: RunId | undefined;
    if (
      !freshContext &&
      // A steer follow-up was declined by the active turn; steering it again loses it.
      command.steerFollowUpOfRunId === undefined &&
      // Steering refuses a command, so a notice that reads like one stays queued.
      !isSlashCommand(command) &&
      (delegatedCompletion !== undefined
        ? waveNoticeText !== undefined ||
          delegatedCompletion.taskIds.every(
            (id) =>
              projection.subagents.find((task) => task.id === id)?.completionWake === "always",
          )
        : noticeKind === "delegated_task" ||
          commandNotice ||
          (!drainHeld && pullRequestWatchNotice && !hasEarlierQueuedPullRequestWake))
    ) {
      const active = projection.runs.find((run) => run.status === "running");
      const providerThread = projection.providerThreads.find(
        (row) => row.id === active?.providerThreadId,
      );
      const activeTurn = projection.providerTurns.find(
        (turn) => turn.runAttemptId === active?.activeAttemptId && turn.status === "running",
      );
      const activeMessage = projection.messages.find(
        (message) => message.id === active?.userMessageId,
      );
      if (
        active !== undefined &&
        activeTurn !== undefined &&
        providerThread?.providerSessionId != null &&
        (!commandNotice || providerThread.goal?.status === "active") &&
        (activeMessage === undefined || !isNativeMaintenanceCommand(activeMessage))
      ) {
        const session = yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isSome(session) &&
          session.value.providerSession.capabilities.turns.supportsActiveSteering &&
          session.value.providerSession.capabilities.turns.activeSteeringInterruptsTools !== true &&
          !(yield* stopReachedRun(command, command.threadId, active.id))
        ) {
          dispatchMode = { type: "steer_active", targetRunId: active.id };
        }
      } else if (!drainHeld && pullRequestWatchNotice) {
        // Park a PR watch wake arriving while the run is still starting so it steers as soon as
        // the provider turn becomes running (if the live session supports non-interrupting steer).
        const starting = projection.runs.find(isLiveRun);
        const startingMessage = projection.messages.find(
          (message) => message.id === starting?.userMessageId,
        );
        if (
          starting !== undefined &&
          (starting.status === "preparing" ||
            starting.status === "starting" ||
            (starting.status === "running" && activeTurn === undefined)) &&
          (startingMessage === undefined || !isNativeMaintenanceCommand(startingMessage)) &&
          !(yield* stopReachedRun(command, command.threadId, starting.id))
        ) {
          const startingProviderThread = projection.providerThreads.find(
            (row) => row.id === starting.providerThreadId,
          );
          // Consult only the live session: ACP drivers (e.g. Antigravity) negotiate active
          // steering dynamically during openSession, while static capabilities start false.
          const liveSession =
            startingProviderThread?.providerSessionId == null
              ? Option.none()
              : yield* providerSessions
                  .get(startingProviderThread.providerSessionId)
                  .pipe(Effect.orElseSucceed(() => Option.none()));
          const knownUnsupportable =
            Option.isSome(liveSession) &&
            (!liveSession.value.providerSession.capabilities.turns.supportsActiveSteering ||
              liveSession.value.providerSession.capabilities.turns.activeSteeringInterruptsTools ===
                true);
          if (!knownUnsupportable) {
            parkedPullRequestSteerRunId = starting.id;
          }
        }
      }
    }
    const rebuiltPullRequestWake =
      pullRequestWatchNotice && command.steerFollowUpAfterRunOrdinal !== undefined
        ? currentPullRequestWatchWakeMessage(projection, command)
        : undefined;
    const notification =
      command.manualContinuationOfRunId === undefined
        ? (rebuiltPullRequestWake?.notification ?? command.notification)
        : {
            source: { kind: "system" as const },
            outcome: "updated" as const,
            summary: "Resumed thread",
          };
    const dispatchText =
      command.manualContinuationOfRunId !== undefined
        ? ""
        : delegatedCompletion === undefined
          ? (rebuiltPullRequestWake?.text ?? command.text)
          : (waveNoticeText ??
            delegatedCompletionWakeDetail(delegatedCompletion.taskIds, projection.subagents));
    const sourcePlanProjection =
      command.sourcePlanRef === undefined
        ? null
        : yield* getProjectionWithPendingEvents(command.sourcePlanRef.threadId, events);
    const sourcePlanArtifact =
      command.sourcePlanRef === undefined
        ? undefined
        : yield* projectionStore
            .getPlan(command.sourcePlanRef.threadId, command.sourcePlanRef.planId)
            .pipe(mapDispatchError(command));
    const sourcePlan = sourcePlanArtifact?.kind === "proposed_plan" ? sourcePlanArtifact : null;
    if (command.sourcePlanRef !== undefined && sourcePlan === null) {
      return yield* reject(
        command,
        "not_found",
        `Proposed plan ${command.sourcePlanRef.planId} does not exist on thread ${command.sourcePlanRef.threadId}.`,
      );
    }
    if (
      sourcePlanProjection !== null &&
      sourcePlanProjection.thread.projectId !== projection.thread.projectId
    ) {
      return yield* reject(
        command,
        "invalid",
        `Proposed plan ${command.sourcePlanRef?.planId} belongs to a different project.`,
      );
    }
    if (sourcePlan !== null && sourcePlan.status !== "active") {
      return yield* reject(command, "invalid", `Proposed plan ${sourcePlan.id} is not active.`);
    }
    const completeSourcePlan = (occurredAt: DateTime.Utc) =>
      sourcePlan === null
        ? Effect.void
        : emit(
            events,
            command,
          )({
            type: "plan.updated",
            threadId: sourcePlan.threadId,
            ...(sourcePlan.runId === null ? {} : { runId: sourcePlan.runId }),
            nodeId: sourcePlan.nodeId,
            occurredAt,
            payload: { ...sourcePlan, status: "completed" },
          });

    let steerWhenReadyRunId: RunId | undefined;
    if (dispatchMode.type === "steer_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        (target?.status === "preparing" ||
          target?.status === "starting" ||
          (target?.status === "running" &&
            !projection.providerTurns.some(
              (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
            ))) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // Such a caller's message waits for its own turn instead.
        if (yield* limitForbidsParkedSteer) {
          dispatchMode = { type: "queue_after_active" };
        } else {
          const adapter = yield* providerAdapters
            .get(target.providerInstanceId)
            .pipe(mapDispatchError(command));
          const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
          yield* commandPolicy
            .decideSteeringExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: target.providerInstanceId,
              capabilities,
            })
            .pipe(mapDispatchError(command));
          yield* ensureSteeringMessage(command, command);
          steerWhenReadyRunId = target.id;
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
      yield* dispatchSteerIntoRun({
        command,
        events,
        effects,
        projection,
        modelSelection:
          delegatedCompletion === undefined && notification === undefined
            ? modelSelection
            : (projection.runs.find((run) => run.id === dispatchMode.targetRunId)?.modelSelection ??
              modelSelection),
        delegatedCompletion,
        ...(notification === undefined ? {} : { notification }),
        targetRunId: dispatchMode.targetRunId,
        messageId: command.messageId,
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        ...(command.suppressedRosterIds === undefined
          ? {}
          : { suppressedRosterIds: command.suppressedRosterIds }),
        attachments: command.attachments,
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        forceRestart: dispatchMode.type === "restart_active",
      });
      return;
    }

    const activeProviderThread =
      quotaSwitch === undefined
        ? dispatchProviderThread(projection, { ...command, delegatedCompletion }, freshContext)
        : projection.providerThreads.find(({ id }) => id === continuedRun?.providerThreadId);
    const activeRun = projection.runs.find(isActiveRun);
    // Messages after failed or stopped worktree setup must wait for a worktree,
    // rather than start in the project checkout.
    const latestRun = latestExecutedRun(projection.runs);
    const worktreeMissingRun =
      activeRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
      latestRun.startedAt === null &&
      latestRun.workspacePreparation?.type === "worktree" &&
      projection.thread.worktreePath === null
        ? latestRun
        : undefined;
    // A steer whose run already ended still keeps its place in the queue.
    const steerFollowUpSource =
      command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
    const steerFollowUpAnchorRun =
      steerFollowUpSource ??
      (command.steerFollowUpAfterRunOrdinal !== undefined
        ? (projection.runs.find((run) => run.ordinal === command.steerFollowUpAfterRunOrdinal) ??
          latestRun ??
          undefined)
        : undefined);
    const startsOrQueuesRun =
      dispatchMode.type === "defer_start" ||
      dispatchMode.type === "start_immediately" ||
      dispatchMode.type === "queue_after_active";
    const isContinuation =
      command.restartContinuationOfRunId !== undefined ||
      command.usageLimitContinuationOfRunId !== undefined ||
      command.manualContinuationOfRunId !== undefined ||
      capContinuation !== undefined;
    const isRestart = command.deliveryIntent === "restart";
    const rawNextQueuedRun =
      activeRun === undefined &&
      worktreeMissingRun === undefined &&
      steerFollowUpAnchorRun === undefined &&
      startsOrQueuesRun &&
      !isContinuation &&
      !isRestart
        ? nextQueuedRun(projection)
        : undefined;
    const pendingQueuedRun =
      rawNextQueuedRun !== undefined &&
      !usageLimitHoldsQueue(projection, rawNextQueuedRun.providerInstanceId, yield* DateTime.now)
        ? rawNextQueuedRun
        : undefined;
    const unsettledSteerAnchorRun =
      activeRun === undefined &&
      worktreeMissingRun === undefined &&
      steerFollowUpAnchorRun === undefined &&
      pendingQueuedRun === undefined &&
      startsOrQueuesRun &&
      !isContinuation &&
      !isRestart &&
      (yield* effectOutbox.hasUnsettledSteer(command.threadId).pipe(mapDispatchError(command)))
        ? (latestRun ?? projection.runs.find((run) => run.status === "queued"))
        : undefined;
    const queueBehindRun =
      activeRun ??
      worktreeMissingRun ??
      steerFollowUpAnchorRun ??
      pendingQueuedRun ??
      unsettledSteerAnchorRun;
    const pendingMergeBackTransfers = pendingMergeBackTransfersForThread(projection);
    const shouldQueue = drainHeld || (queueBehindRun !== undefined && startsOrQueuesRun);
    // An explicit pick queued ahead reaches the thread only when its run starts. A goal or
    // restart command that stops the active run goes first, so nothing queued applies before it.
    // Buffered provider wakes drain output their own provider already produced.
    const incomingMessage = { ...command, delegatedCompletion };
    // A message that names no model runs on the thread's pick when it starts, not a copy from now.
    const followsThreadSelection =
      command.modelSelection === undefined &&
      (command.scheduledTaskId !== undefined ||
        (shouldQueue &&
          !followsCurrentConversation(incomingMessage) &&
          !isBufferedProviderNotification(incomingMessage)));
    if (
      shouldQueue &&
      // A steer whose run ended keeps the thread's selection, as it did before it queued.
      queueBehindRun !== steerFollowUpAnchorRun &&
      steerWhenReadyRunId === undefined &&
      command.modelSelection === undefined &&
      queuedRunStop === undefined &&
      !followsCurrentConversation(incomingMessage) &&
      !isBufferedProviderNotification(incomingMessage)
    ) {
      modelSelection = queueTailModelSelection(projection);
    }
    yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
    // Client messages resume held queues; server continuations and scheduled tasks do not.
    // Provider failure or usage limits re-hold the queue.
    const worktreeSetupUnresolved = worktreeSetupPending(projection);
    const sentByUserFromClient =
      command.steerFollowUpOfRunId === undefined &&
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      command.scheduledTaskId === undefined;
    const heldRunsToRelease =
      !drainHeld && sentByUserFromClient && startsOrQueuesRun && !worktreeSetupUnresolved
        ? projection.runs.filter((run) => run.status === "queued" && run.queueHeld === true)
        : [];
    const releasedAt = yield* DateTime.now;
    for (const held of heldRunsToRelease) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: held.id,
        providerInstanceId: held.providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...held, queueHeld: false, ...(held.drainHeld ? { drainHeld: false } : {}) },
      });
    }
    for (const transfer of pendingMergeBackTransfers) {
      yield* emit(
        events,
        command,
      )({
        type: "context-transfer.updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: releasedAt,
        payload: {
          ...transfer,
          status: "superseded",
          error: "Merge-back was removed; this context was not applied.",
          updatedAt: releasedAt,
        },
      });
    }
    if (shouldQueue) {
      const queueProviderThread =
        activeProviderThread ??
        projection.providerThreads.find(
          (candidate) => candidate.id === queueBehindRun?.providerThreadId,
        );
      if (queueProviderThread === undefined && !drainHeld) {
        return yield* reject(
          command,
          "invalid",
          `Active run ${queueBehindRun?.id} has no provider thread for queued dispatch.`,
        );
      }
      const now = yield* DateTime.now;
      const ordinal = nextRunOrdinal(projection);
      const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
      const targetProviderThread = freshContext
        ? undefined
        : modelSelection.instanceId === queueProviderThread?.providerInstanceId
          ? queueProviderThread
          : rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0];
      const queuedAdapter = yield* providerAdapters
        .get(modelSelection.instanceId)
        .pipe(mapDispatchError(command));
      const selectedProviderSession =
        targetProviderThread?.providerSessionId === null ||
        targetProviderThread?.providerSessionId === undefined
          ? undefined
          : projection.providerSessions.find(
              (candidate) => candidate.id === targetProviderThread.providerSessionId,
            );
      const queuedCapabilities =
        selectedProviderSession?.capabilities ??
        (yield* queuedAdapter.getCapabilities().pipe(mapDispatchError(command)));
      if (!drainHeld) {
        yield* mapDispatchError(command)(
          commandPolicy.ensureQueuedMessages({
            commandId: command.commandId,
            threadId: command.threadId,
            providerInstanceId: modelSelection.instanceId,
            capabilities: queuedCapabilities,
          }),
        );
      }
      const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
        id: idAllocator.derive.providerThread({
          driver: queuedAdapter.driver,
          nativeThreadId: `pending:${runId}`,
        }),
        driver: queuedAdapter.driver,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: null,
        appThreadId: command.threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        contextUsage: null,
        nativeMetadata: null,
        goal: null,
        createdAt: now,
        updatedAt: now,
      };
      const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
      const rootNodeId = idAllocator.derive.rootNode({ runId });
      // Queue release prepares this workspace before the provider starts, drained or not.
      const workspacePreparation =
        command.dispatchMode.type === "defer_start"
          ? command.dispatchMode.workspaceStrategy
          : undefined;
      const checkpointScope =
        workspacePreparation !== undefined ||
        queueBehindRun?.status === "preparing" ||
        worktreeMissingRun !== undefined
          ? null
          : yield* resolveRuntimeCwd(runtimePolicy, {
              thread: projection.thread,
              modelSelection,
            }).pipe(
              Effect.flatMap((resolvedCwd) =>
                Effect.flatMap(HostProcess.WorkingDirectory, (workingDirectory) =>
                  makeRootRunScope({
                    idAllocator,
                    threadId: command.threadId,
                    runId,
                    rootNodeId,
                    providerThreadId: queuedProviderThread.id,
                    cwd:
                      resolvedCwd ??
                      selectedProviderSession?.cwd ??
                      projection.thread.worktreePath ??
                      workingDirectory,
                    createdAt: now,
                  }),
                ),
              ),
              mapDispatchError(command),
            );
      const queueIsHeld = projection.runs.some(
        (candidate) =>
          candidate.status === "queued" &&
          candidate.queueHeld === true &&
          candidate.drainHeld !== true,
      );
      // Buffered wakes need a T3 run for output the CLI already started producing.
      // Stop still holds wakes that arrive before the active run settles.
      const wakeSkipsHold =
        !worktreeSetupUnresolved &&
        activeRun !== undefined &&
        queueIsHeld &&
        command.createdBy === "agent" &&
        command.creationSource === "provider" &&
        !(yield* stopReachedRun(command, command.threadId, activeRun.id));
      const existingTurnItemId = idAllocator.derive.userTurnItem({ messageId: command.messageId });
      const existingItem = projection.turnItems.find(
        (item) =>
          (item.type === "user_message" && item.messageId === command.messageId) ||
          (item.type === "notification" && item.id === existingTurnItemId),
      );
      let steerFollowUpQueuePosition: number | undefined;
      if (command.steerFollowUpAfterRunOrdinal !== undefined) {
        const afterRunOrdinal = command.steerFollowUpAfterRunOrdinal;
        const steerOrdinal = existingItem?.ordinal ?? -1;
        const notificationMessageIdsByItemId = new Map(
          projection.messages.map(
            (item) => [idAllocator.derive.userTurnItem({ messageId: item.id }), item.id] as const,
          ),
        );
        // Earlier declined steers have newer runs but retain their original turn-item ordinals.
        const earlierSteerMessageIds = new Set(
          projection.turnItems.flatMap((item) => {
            if (item.ordinal >= steerOrdinal) return [];
            if (item.type === "user_message") return [item.messageId];
            if (item.type === "notification") {
              const messageId = notificationMessageIdsByItemId.get(item.id);
              return messageId === undefined ? [] : [messageId];
            }
            return [];
          }),
        );
        steerFollowUpQueuePosition =
          Math.max(
            0,
            ...projection.runs
              .filter(
                (candidate) =>
                  candidate.status === "queued" &&
                  (candidate.ordinal <= afterRunOrdinal ||
                    earlierSteerMessageIds.has(candidate.userMessageId)),
              )
              .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
          ) + 1;
      }
      const ordinarilyHeld =
        worktreeMissingRun !== undefined ||
        // A restart can recover a never-started steer even after its target run finished.
        steerFollowUpSource?.status === "cancelled" ||
        (steerFollowUpSource !== undefined && existingItem?.startedAt === null) ||
        (heldRunsToRelease.length === 0 &&
          queueIsHeld &&
          !wakeSkipsHold &&
          queuedRunStop?.skipsHeldQueue !== true);
      const effectiveSteerWhenReadyRunId =
        steerWhenReadyRunId ??
        (!ordinarilyHeld && !drainHeld ? parkedPullRequestSteerRunId : undefined);
      // Merge consecutive queued PR watch wakes into the trailing queued wake so queue-only
      // providers (or starting/compacting runs) receive one combined update instead of N turns.
      if (
        pullRequestWatchNotice &&
        !drainHeld &&
        command.steerFollowUpOfRunId === undefined &&
        command.steerFollowUpAfterRunOrdinal === undefined &&
        queuedRunStop === undefined &&
        existingItem === undefined
      ) {
        const tailQueuedRun = queuedRunsInDeliveryOrder(projection).at(-1);
        const tailMessage =
          tailQueuedRun === undefined
            ? undefined
            : projection.messages.find((item) => item.id === tailQueuedRun.userMessageId);
        if (
          tailQueuedRun !== undefined &&
          tailQueuedRun.status === "queued" &&
          (tailQueuedRun.queueHeld === true) === ordinarilyHeld &&
          (effectiveSteerWhenReadyRunId === undefined ||
            tailQueuedRun.steerWhenReadyRunId === effectiveSteerWhenReadyRunId) &&
          tailQueuedRun.drainHeld !== true &&
          tailQueuedRun.freshContext !== true &&
          tailQueuedRun.outputSchema === undefined &&
          isPullRequestWatchNotice(tailMessage) &&
          !isStalePullRequestWatchMessage(projection, tailMessage, incomingPullRequestStamps)
        ) {
          const coalesced = coalescePullRequestWatchWakes(tailMessage!, {
            text: dispatchText,
            notification,
          });
          if (coalesced !== undefined) {
            yield* emit(
              events,
              command,
            )({
              type: "message.updated",
              threadId: command.threadId,
              runId: tailQueuedRun.id,
              ...(tailQueuedRun.rootNodeId === null ? {} : { nodeId: tailQueuedRun.rootNodeId }),
              providerInstanceId: tailQueuedRun.providerInstanceId,
              occurredAt: now,
              payload: {
                ...tailMessage!,
                text: coalesced.text,
                notification: coalesced.notification,
                updatedAt: now,
              },
            });
            return;
          }
        }
      }
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: queuedProviderThread.id,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "queued",
        ...(command.explicitQueue === true ? { explicitQueue: true as const } : {}),
        ...(effectiveSteerWhenReadyRunId === undefined
          ? {}
          : { steerWhenReadyRunId: effectiveSteerWhenReadyRunId }),
        ...(ordinarilyHeld || drainHeld ? { queueHeld: true } : {}),
        ...(!ordinarilyHeld && drainHeld ? { drainHeld: true } : {}),
        ...(workspacePreparation === undefined ? {} : { workspacePreparation }),
        queuePosition:
          queuedRunStop !== undefined
            ? 1
            : (steerFollowUpQueuePosition ??
              Math.max(
                0,
                ...projection.runs
                  .filter((candidate) => candidate.status === "queued")
                  .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
              ) + 1),
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        contextHandoffId: null,
        ...runContinuationFields(command),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...quotaRunFields,
        ...capRunFields,
        ...(yield* runBinding(projection.thread, modelSelection.instanceId)),
        ...maintenance,
        ...(freshContext ? { freshContext: true } : {}),
        ...output,
      };
      const { attempt, rootNode, message } = buildRunStart({
        command,
        runId,
        attemptId,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: queuedProviderThread.id,
        checkpointScopeId: checkpointScope?.id ?? null,
        text: dispatchText,
        followsThreadSelection,
        delegatedCompletion,
        notification,
        now,
      });
      const emitEvent = emit(events, command);
      if (targetProviderThread === undefined) {
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: queuedProviderThread,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      if (steerFollowUpQueuePosition !== undefined) {
        for (const queued of projection.runs) {
          if (
            queued.status !== "queued" ||
            (queued.queuePosition ?? queued.ordinal) < steerFollowUpQueuePosition
          )
            continue;
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: queued.id,
            providerInstanceId: queued.providerInstanceId,
            occurredAt: now,
            payload: {
              ...queued,
              ...(heldRunsToRelease.includes(queued) ? { queueHeld: false } : {}),
              queuePosition: (queued.queuePosition ?? queued.ordinal) + 1,
            },
          });
        }
      }
      yield* completeSourcePlan(now);
      yield* emitRunStart(emitEvent, { attempt, rootNode, checkpointScope, now });
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      if (existingItem?.type === "user_message") {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...existingItem,
            runId,
            nodeId: rootNodeId,
            providerThreadId: queuedProviderThread.id,
            providerTurnId: null,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      } else if (existingItem?.type === "notification") {
        // Hold the fallback row as a pending queued user_message so all timeline, window, and
        // shell SQL filters hide it through queued_input_idx; promoteQueuedRun/failQueuedRunStart
        // rebuild the notification card from the current message when it runs or fails.
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: existingItem.id,
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: queuedProviderThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existingItem.ordinal,
            status: "pending",
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: now,
            type: "user_message",
            createdBy: command.createdBy,
            creationSource: command.creationSource,
            ...(command.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: command.scheduledTaskId }),
            ...(command.senderThreadId === undefined
              ? {}
              : { senderThreadId: command.senderThreadId }),
            ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
            ...(command.idleCompaction === undefined
              ? {}
              : { idleCompaction: command.idleCompaction }),
            messageId: command.messageId,
            inputIntent: "queued_turn",
            text: dispatchText,
            attachments: command.attachments,
            ...(command.context ? { context: command.context } : {}),
          },
        });
      }
      if (queuedRunStop !== undefined) {
        return yield* stopRunForQueuedCommand({
          command,
          events,
          effects,
          projection: yield* getProjectionWithPendingEvents(command.threadId, events),
          queuedRunId: runId,
          targetRunId: queuedRunStop.runId,
          reason: queuedRunStop.reason,
          now,
        });
      }
      return;
    }
    return yield* startMessageRun({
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
    });
  });

  return {
    turnStartedModes,
    refuseNativeSubagentMessage,
    limitRecoveryParentIsOpen,
    quotaSwitchCandidates,
    hasOutstandingDelegationBarrier,
    dispatchMessage,
    backgroundSubagentOutlivesRun,
    dispatchQueuedMessagePromoteToSteer,
    dispatchQueuedRunReorder,
    dispatchRunOutputSubmit,
    dispatchQueuedRunEdit,
  };
};

export type MessageDispatch = ReturnType<typeof makeMessageDispatch>;
