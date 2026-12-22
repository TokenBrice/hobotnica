import {
  isCompactionCommandMessage,
  OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  parseGoalCommand,
} from "@hobotnica/contracts";
import { outputRequestProblem } from "../runOutput.ts";
import { isSlashCommand } from "@hobotnica/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { goalCommandStopsActiveRun, isNativeMaintenanceCommand } from "../CommandPolicy.ts";
import { withoutGuestAttribution } from "../guestAttribution.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { isAutomaticCompletionRun, queuedRunsInDeliveryOrder } from "../QueuedRunOrder.ts";
import { reject } from "./errors.ts";
import {
  DEFERRED_STEER_COMMAND_PREFIX,
  currentMonitorPullRequestStamps,
  currentPullRequestWatchWake,
  isLiveRun,
  isPullRequestWatchNotice,
  isStalePullRequestWatchWake,
  monitorPullRequestStamps,
  pullRequestWatchStampsOverlap,
  queuedRunCancellationEvents,
  queuedRunModelSelection,
} from "./helpers.ts";
import type { OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { QueuedRuns } from "./queuedRuns.ts";
import type { RunControl } from "./runControl.ts";
import {
  ensureSteeringMessage,
  limitForbidsParkedSteer,
  type makeMessageSteering,
} from "./messageSteering.ts";

type QueuedMessageCommandsDeps = OrchestratorServices & OrchestratorCore & QueuedRuns & RunControl;

export const makeQueuedMessageCommands = (
  ctx: QueuedMessageCommandsDeps,
  dispatchSteerIntoRun: ReturnType<typeof makeMessageSteering>["dispatchSteerIntoRun"],
) => {
  const {
    commandPolicy,
    emit,
    ensureGoalCommandSupported,
    goalDriverFor,
    loadProjectionForCommand,
    mapDispatchError,
    providerAdapters,
    providerSessions,
    rebindQueuedRun,
    stopReachedRun,
    stopRunForQueuedCommand,
  } = ctx;

  const dispatchQueuedMessagePromoteToSteer = Effect.fn(
    "Orchestrator.dispatchQueuedMessagePromoteToSteer",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      [
        "runs",
        "nodes",
        "attempts",
        "messages",
        "providerThreads",
        "providerTurns",
        "providerSessions",
        "turnItems",
        "runtimeRequests",
        "subagents",
      ],
      // User messages measure a restart's model switch. Steering reads root and live nodes only.
      { turnItemTypes: ["user_message"], messageRoles: ["user"], omitSettledLeafNodes: true },
    );
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return yield* reject(command, "invalid", `Thread ${command.threadId} is not active.`);
    }
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.queuedRunId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* reject(command, "invalid", `Queued run ${command.queuedRunId} is not queued.`);
    }
    const queuedRootNode =
      queuedRun.rootNodeId === null
        ? undefined
        : projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
    const queuedAttempt =
      queuedRun.activeAttemptId === null
        ? undefined
        : projection.attempts.find((candidate) => candidate.id === queuedRun.activeAttemptId);
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (
      queuedRootNode === undefined ||
      queuedAttempt === undefined ||
      queuedMessage === undefined
    ) {
      return yield* reject(
        command,
        "invalid",
        `Queued run ${queuedRun.id} is missing message or execution state.`,
      );
    }
    const isDeferredPullRequestSteer =
      command.commandId.startsWith(DEFERRED_STEER_COMMAND_PREFIX) &&
      queuedRun.steerWhenReadyRunId === command.targetRunId &&
      queuedMessage.delegatedCompletion === undefined &&
      isPullRequestWatchNotice(queuedMessage);
    if (
      (queuedMessage.delegatedCompletion !== undefined ||
        queuedMessage.notification !== undefined) &&
      !isDeferredPullRequestSteer
    ) {
      return yield* reject(
        command,
        "invalid",
        "Automatic completion deliveries cannot be promoted to Steer.",
      );
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    if (isDeferredPullRequestSteer) {
      if (isStalePullRequestWatchWake(projection, queuedRun)) {
        for (const event of queuedRunCancellationEvents(projection, queuedRun, now)) {
          yield* emitEvent(event);
        }
        return;
      }
      const rebuilt = currentPullRequestWatchWake(projection, queuedRun);
      const effectiveMessage = rebuilt ?? queuedMessage;
      const target = projection.runs.find((run) => run.id === command.targetRunId);
      const targetMessage = projection.messages.find(
        (message) => message.id === target?.userMessageId,
      );
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      );
      const runningTurn = projection.providerTurns.find(
        (turn) => turn.runAttemptId === target?.activeAttemptId && turn.status === "running",
      );
      const liveSession =
        providerThread?.providerSessionId == null
          ? Option.none()
          : yield* providerSessions
              .get(providerThread.providerSessionId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
      const effectiveStamps = monitorPullRequestStamps(effectiveMessage.notification?.source);
      const orderedQueued = queuedRunsInDeliveryOrder(projection);
      const queuedIndex = orderedQueued.findIndex((candidate) => candidate.id === queuedRun.id);
      const blockedByEarlierQueuedWake =
        queuedIndex > 0 &&
        orderedQueued.slice(0, queuedIndex).some((earlier) => {
          const earlierMessage = projection.messages.find(
            (candidate) => candidate.id === earlier.userMessageId,
          );
          return pullRequestWatchStampsOverlap(
            effectiveStamps,
            currentMonitorPullRequestStamps(projection, earlierMessage),
          );
        });
      const canSteerWithoutInterrupt =
        queuedRun.queueHeld !== true &&
        !blockedByEarlierQueuedWake &&
        target?.status === "running" &&
        runningTurn !== undefined &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        Option.isSome(liveSession) &&
        liveSession.value.providerSession.capabilities.turns.supportsActiveSteering &&
        liveSession.value.providerSession.capabilities.turns.activeSteeringInterruptsTools !==
          true &&
        !(yield* stopReachedRun(command, command.threadId, target.id));
      if (!canSteerWithoutInterrupt) {
        const { steerWhenReadyRunId: _, ...unparked } = queuedRun;
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: queuedRun.id,
          nodeId: queuedRootNode.id,
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload: unparked,
        });
        if (rebuilt !== undefined) {
          yield* emitEvent({
            type: "message.updated",
            threadId: command.threadId,
            runId: queuedRun.id,
            nodeId: queuedRootNode.id,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: { ...rebuilt, updatedAt: now },
          });
        }
        return;
      }
      for (const event of queuedRunCancellationEvents(projection, queuedRun, now)) {
        yield* emitEvent(event);
      }
      const queuedPos = queuedRun.queuePosition ?? queuedRun.ordinal;
      const steerFollowUpAfterRunOrdinal = Math.max(
        0,
        ...projection.runs
          .filter(
            (candidate) =>
              candidate.id !== queuedRun.id &&
              (candidate.status !== "queued" ||
                (candidate.queuePosition ?? candidate.ordinal) < queuedPos),
          )
          .map((candidate) => candidate.ordinal),
      );
      yield* dispatchSteerIntoRun({
        command,
        events,
        effects,
        projection,
        modelSelection: target.modelSelection,
        targetRunId: command.targetRunId,
        messageId: effectiveMessage.id,
        text: effectiveMessage.text,
        attachments: effectiveMessage.attachments,
        ...(effectiveMessage.context ? { context: effectiveMessage.context } : {}),
        ...(effectiveMessage.suppressedRosterIds === undefined
          ? {}
          : { suppressedRosterIds: effectiveMessage.suppressedRosterIds }),
        createdBy: effectiveMessage.createdBy,
        creationSource: effectiveMessage.creationSource,
        ...(effectiveMessage.notification === undefined
          ? {}
          : { notification: effectiveMessage.notification }),
        ...(effectiveMessage.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: effectiveMessage.scheduledTaskId }),
        ...(effectiveMessage.senderThreadId === undefined
          ? {}
          : { senderThreadId: effectiveMessage.senderThreadId }),
        ...(effectiveMessage.linkedSender === undefined
          ? {}
          : { linkedSender: effectiveMessage.linkedSender }),
        ...(effectiveMessage.idleCompaction === undefined
          ? {}
          : { idleCompaction: effectiveMessage.idleCompaction }),
        steerFollowUpAfterRunOrdinal,
        forceRestart: false,
      });
      return;
    }
    // A scheduled delivery steers on the thread's current pick, so /goal must suit that provider.
    const modelSelection = queuedRunModelSelection(projection, queuedRun);
    const parsedGoalCommand = parseGoalCommand(queuedMessage);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    const target = projection.runs.find((run) => run.id === command.targetRunId);
    const targetMessage = projection.messages.find(
      (message) => message.id === target?.userMessageId,
    );
    // A compacting turn cannot take steering input, so steering skips the compaction instead.
    if (
      target !== undefined &&
      targetMessage !== undefined &&
      isCompactionCommandMessage(targetMessage)
    ) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        isLiveRun(target) && !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Skipped compaction to send a queued message",
        now,
      });
    }
    // Skipping compaction starts the message as its own turn; steering would join the current one.
    if (queuedRun.freshContext === true) {
      return yield* reject(
        command,
        "invalid",
        "A message that starts a fresh session can't steer the current turn.",
      );
    }
    // Steering joins a turn that was not asked for this message's result, so it would be lost.
    if (queuedRun.outputSchema !== undefined) {
      return yield* reject(
        command,
        "invalid",
        "A message that asks for a result can't steer the current turn.",
      );
    }
    // A steered command replaces the turn's task, so promoting one only moves it first.
    if (goalCommand !== null || isSlashCommand(queuedMessage)) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      const goal = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.goal;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        goalCommand !== null &&
        target !== undefined &&
        isLiveRun(target) &&
        goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Stopped to apply /goal",
        now,
      });
    }
    if (
      (target?.status === "preparing" ||
        target?.status === "starting" ||
        (target?.status === "running" &&
          !projection.providerTurns.some(
            (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
          ))) &&
      !(yield* stopReachedRun(command, command.threadId, target.id))
    ) {
      if (yield* limitForbidsParkedSteer) {
        return yield* reject(
          command,
          "busy",
          "The current turn is not running yet. Try again once it is.",
        );
      }
      yield* ensureSteeringMessage(command, queuedMessage);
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
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, steerWhenReadyRunId: target.id },
      });
      return;
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRun,
        status: "cancelled",
        queuePosition: null,
        completedAt: now,
      },
    });
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedAttempt,
        status: "cancelled",
        completedAt: now,
      },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRootNode,
        status: "cancelled",
        completedAt: now,
      },
    });

    yield* dispatchSteerIntoRun({
      command,
      events,
      effects,
      projection,
      modelSelection,
      targetRunId: command.targetRunId,
      messageId: queuedMessage.id,
      text: queuedMessage.text,
      attachments: queuedMessage.attachments,
      ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
      ...(queuedMessage.suppressedRosterIds === undefined
        ? {}
        : { suppressedRosterIds: queuedMessage.suppressedRosterIds }),
      createdBy: queuedMessage.createdBy,
      creationSource: queuedMessage.creationSource,
      ...(queuedMessage.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: queuedMessage.scheduledTaskId }),
      ...(queuedMessage.senderThreadId === undefined
        ? {}
        : { senderThreadId: queuedMessage.senderThreadId }),
      ...(queuedMessage.linkedSender === undefined
        ? {}
        : { linkedSender: queuedMessage.linkedSender }),
      ...(queuedMessage.idleCompaction === undefined
        ? {}
        : { idleCompaction: queuedMessage.idleCompaction }),
      forceRestart: false,
    });
  });

  const dispatchQueuedRunReorder = Effect.fn("Orchestrator.dispatchQueuedRunReorder")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages"], {
      messageRoles: ["user"],
    });
    const queuedRuns = queuedRunsInDeliveryOrder(projection);
    const moving = queuedRuns.find((run) => run.id === command.runId);
    if (moving === undefined) {
      return yield* reject(command, "invalid", `Run ${command.runId} is not queued.`);
    }
    const movingMessage = projection.messages.find(
      (candidate) => candidate.id === moving.userMessageId,
    );
    if (
      movingMessage?.delegatedCompletion !== undefined ||
      movingMessage?.notification !== undefined
    ) {
      return yield* reject(
        command,
        "invalid",
        "Automatic completion deliveries cannot be reordered.",
      );
    }
    const automaticRuns = queuedRuns.filter((run) => isAutomaticCompletionRun(projection, run));
    if (
      command.beforeRunId !== null &&
      automaticRuns.some((run) => run.id === command.beforeRunId)
    ) {
      return yield* reject(
        command,
        "invalid",
        "Queued messages cannot be reordered ahead of automatic completion delivery.",
      );
    }
    const reorderableRuns = queuedRuns.filter((run) => !isAutomaticCompletionRun(projection, run));
    const withoutMoving = reorderableRuns.filter((run) => run.id !== command.runId);
    const beforeIndex =
      command.beforeRunId === null
        ? withoutMoving.length
        : withoutMoving.findIndex((run) => run.id === command.beforeRunId);
    if (beforeIndex === -1) {
      return yield* reject(
        command,
        "invalid",
        `Queue target ${command.beforeRunId} is not queued.`,
      );
    }
    const reordered = [
      ...automaticRuns,
      ...withoutMoving.slice(0, beforeIndex),
      moving,
      ...withoutMoving.slice(beforeIndex),
    ];
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* Effect.forEach(
      reordered,
      (run, index) =>
        Effect.gen(function* () {
          const queuePosition = index + 1;
          if (run.queuePosition === queuePosition) {
            return;
          }
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...run,
              queuePosition,
            },
          });
        }),
      { concurrency: 1 },
    );
  });

  const dispatchQueuedRunEdit = Effect.fn("Orchestrator.dispatchQueuedRunEdit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    if (command.text.trim().length === 0) {
      return yield* reject(
        command,
        "invalid",
        `Queued run ${command.runId} cannot be edited to an empty message.`,
      );
    }
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages", "turnItems"], {
      turnItemTypes: ["user_message"],
      messageRoles: ["user"],
    });
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* reject(command, "invalid", `Run ${command.runId} is not queued.`);
    }
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (queuedMessage === undefined) {
      return yield* reject(command, "invalid", `Queued run ${queuedRun.id} has no user message.`);
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* reject(command, "invalid", "Automatic completion deliveries cannot be edited.");
    }
    // The agent text and the shown text of a guest message must stay the guest's words.
    if (queuedMessage.context?.guest !== undefined) {
      return yield* reject(
        command,
        "invalid",
        "A guest's message cannot be edited. Cancel it instead.",
      );
    }
    const modelSelection = command.modelSelection ?? queuedRunModelSelection(projection, queuedRun);
    yield* ensureGoalCommandSupported(
      command,
      { text: command.text, attachments: command.attachments ?? queuedMessage.attachments },
      modelSelection.instanceId,
    );
    const editProblem =
      queuedRun.outputSchema === undefined
        ? null
        : outputRequestProblem(queuedRun.outputSchema, {
            text: command.text,
            attachments: command.attachments ?? queuedMessage.attachments,
          });
    if (editProblem !== null) {
      return yield* reject(command, "invalid", editProblem);
    }
    const queuedTurnItem = projection.turnItems.find(
      (candidate) => candidate.type === "user_message" && candidate.messageId === queuedMessage.id,
    );

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    let updatedRun =
      command.modelSelection === undefined
        ? queuedRun
        : {
            ...(yield* rebindQueuedRun(queuedRun, modelSelection.instanceId)),
            modelSelection,
            providerInstanceId: modelSelection.instanceId,
          };
    if (
      updatedRun.steerWhenReadyRunId !== undefined &&
      (isSlashCommand({
        text: command.text,
        attachments: command.attachments ?? queuedMessage.attachments,
      }) ||
        (yield* limitForbidsParkedSteer))
    ) {
      const { steerWhenReadyRunId: _, ...queued } = updatedRun;
      updatedRun = queued;
    }
    if (updatedRun !== queuedRun) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: updatedRun.providerInstanceId,
        occurredAt: now,
        payload: updatedRun,
      });
    }
    const editedAttachments =
      command.attachments === undefined ? {} : { attachments: command.attachments };
    const { followsThreadSelection: _followsThreadSelection, ...pinnedMessage } = queuedMessage;
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: withoutGuestAttribution({
        ...(command.modelSelection === undefined ? queuedMessage : pinnedMessage),
        text: command.text,
        ...editedAttachments,
        ...(command.context ? { context: command.context } : {}),
        ...(command.suppressedRosterIds === undefined
          ? {}
          : { suppressedRosterIds: command.suppressedRosterIds }),
        updatedAt: now,
      }),
    });
    if (queuedTurnItem !== undefined && queuedTurnItem.type === "user_message") {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: withoutGuestAttribution({
          ...queuedTurnItem,
          text: command.text,
          ...editedAttachments,
          ...(command.context ? { context: command.context } : {}),
          updatedAt: now,
        }),
      });
    }
    // Thread deletion only cleans files the thread still references.
    const keptAttachmentIds = new Set(
      (command.attachments ?? queuedMessage.attachments).map((attachment) => attachment.id),
    );
    const droppedAttachmentIds = queuedMessage.attachments
      .map((attachment) => attachment.id)
      .filter((id) => !keptAttachmentIds.has(id));
    if (droppedAttachmentIds.length > 0) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:attachment.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "attachment.cleanup",
            attachmentIds: droppedAttachmentIds,
            skipReferenced: true,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  return { dispatchQueuedMessagePromoteToSteer, dispatchQueuedRunReorder, dispatchQueuedRunEdit };
};
