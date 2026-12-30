import { MAX_WAKE_GROUP_MEMBERS, wakeGroupAdmissionError } from "../WakeGroups.ts";
import { delegatedAdmissionLimit, resolvedWorkspaceAccess } from "../DelegatedAdmission.ts";
import {
  MessageId,
  OrchestrationV2Command,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  resolveProjectProviderInstanceEnabled,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { capSubagentForStorage, capTurnItemForStorage } from "../storageCaps.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import { pinDelegatedFork } from "../ContextHandoffService.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { exceededDispatchModeLimit, unrecordedContinuationModes } from "../DispatchModeLimit.ts";
import {
  makeSubagentChildThread,
  subagentThreadTitle,
} from "@hobotnica/provider-core/server/subagentProjection";
import {
  OrchestratorProjectionError,
  OrchestratorProviderAdapterError,
  OrchestratorThreadAboveModeLimitError,
  type DispatchRejectionReason,
  reject,
} from "./errors.ts";
import {
  decodeDelegatedTaskRow,
  encodeDelegatedTaskLifecycle,
  transitionDelegatedTask,
} from "./delegatedTaskReducer.ts";
import {
  type OrchestratorDispatchCommand,
  contextSourcePointForRun,
  providerTurnForRun,
} from "./helpers.ts";
import type { OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { RunControl } from "./runControl.ts";
import type { MessageDispatch } from "./messageDispatch.ts";

type DelegatedTaskDispatchDeps = OrchestratorServices &
  OrchestratorCore &
  RunControl &
  MessageDispatch;

/** Decides new delegated tasks and explicit or automatic resumes of paused ones. */
export const makeDelegatedTaskDispatch = (ctx: DelegatedTaskDispatchDeps) => {
  const {
    backgroundSubagentOutlivesRun,
    dispatchMessage,
    emit,
    eventSink,
    getProjectionWithPendingEvents,
    idAllocator,
    mapDispatchError,
    nextTurnItemOrdinal,
    projectionStore,
    providerAdapters,
    providerSessions,
    refuseAboveDispatchModeLimit,
    serverSettings,
    stopReachedRun,
    subagentCount,
    wakeGroups,
  } = ctx;

  const dispatchDelegatedTaskRequest = Effect.fn("orchestrationV2.dispatch.delegatedTaskRequest")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
      wave?: {
        readonly waveId: string;
        readonly rosterName?: string;
        readonly seatIndex: number;
        readonly contextForkPin?: NonNullable<
          Extract<OrchestrationV2DomainEvent, { type: "wave.created" }>["payload"]["contextForkPin"]
        > | null;
      },
    ) {
      if (command.completionWake === "group_barrier" && command.wakeGroup === undefined) {
        return yield* reject(command, "invalid", "Group barrier requires a wake group.");
      }
      if (command.wakeGroup !== undefined) {
        const group = yield* wakeGroups
          .get(command.parentThreadId, command.parentRunId, command.wakeGroup)
          .pipe(mapDispatchError(command));
        if (
          group !== undefined &&
          (group.state !== "open" || group.member_count >= MAX_WAKE_GROUP_MEMBERS)
        ) {
          return yield* reject(command, "invalid", wakeGroupAdmissionError);
        }
      }

      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      if (
        parentRun === undefined ||
        parentProjection.thread.deletedAt !== null ||
        parentProjection.thread.archivedAt !== null ||
        (wave === undefined &&
          !(isActiveRun(parentRun) || (yield* backgroundSubagentOutlivesRun(parentRun))))
      ) {
        return yield* reject(
          command,
          "invalid",
          `Parent run ${command.parentRunId} is not active.`,
        );
      }
      if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
        return yield* reject(command, "invalid", `Parent run ${command.parentRunId} is stopping.`);
      }
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentNode === undefined ||
        parentNode.runId !== parentRun.id ||
        parentRun.rootNodeId === null
      ) {
        return yield* reject(
          command,
          "invalid",
          `Parent node ${command.parentNodeId} is not part of active run ${parentRun.id}.`,
        );
      }

      const contextForkPin =
        wave !== undefined || command.forkLatestStable !== true
          ? wave?.contextForkPin
          : yield* pinDelegatedFork(
              projectionStore,
              command.parentThreadId,
              parentRun.ordinal,
            ).pipe(mapDispatchError(command));
      const contextForkSource =
        contextForkPin == null
          ? contextForkPin
          : { threadId: contextForkPin.threadId, runId: contextForkPin.runId };

      const targetAdapter = yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: command.modelSelection.instanceId,
              cause,
            }),
        ),
      );

      const now = command.createdAt ?? (yield* DateTime.now);
      const taskNodeId = idAllocator.derive.delegatedTaskNode({
        commandId: command.commandId,
      });
      const childThreadId = idAllocator.derive.delegatedTaskThread({
        commandId: command.commandId,
      });
      const workspaceId =
        command.workspaceReservationDirectory === undefined
          ? undefined
          : new Uint8Array(
              yield* Effect.promise(() =>
                globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(childThreadId)),
              ),
            )
              .toHex()
              .slice(0, 16);
      const workspaceStrategy =
        command.workspaceStrategy?.type === "worktree" &&
        command.workspaceReservationDirectory !== undefined
          ? {
              ...command.workspaceStrategy,
              reservationPath: `${command.workspaceReservationDirectory}/child-${workspaceId}`,
              branch:
                command.workspaceStrategy.branch ??
                `hbt/child/${
                  (command.title ?? command.task)
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/gu, "-")
                    .slice(0, 32)
                    .replace(/^-|-$/gu, "") || "task"
                }-${workspaceId}`,
            }
          : command.workspaceStrategy;
      const childMessageId = idAllocator.derive.delegatedTaskMessage({
        commandId: command.commandId,
      });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const taskTitle = subagentThreadTitle({
        parentTitle: parentProjection.thread.title,
        prompt: command.task,
        ...(command.title === undefined ? {} : { title: command.title }),
        ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
      });
      const workspaceAccess = resolvedWorkspaceAccess(command.workspaceAccess, targetAdapter);
      const childThread: OrchestrationV2AppThread = {
        ...makeSubagentChildThread({
          parentThread: parentProjection.thread,
          childThreadId,
          parentNodeId: taskNodeId,
          activeProviderThreadId: null,
          providerInstanceId: command.modelSelection.instanceId,
          modelSelection: command.modelSelection,
          title: taskTitle,
          now,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
        }),
        ...(contextForkSource === undefined ? {} : { contextForkSource }),
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        ...(command.workspaceStrategy === undefined ? {} : { branch: null, worktreePath: null }),
        delegatedAdmissionLimit: delegatedAdmissionLimit(targetAdapter),
        ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
      };
      const task: OrchestrationV2Subagent = {
        ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: command.createdBy,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        modelSelection: command.modelSelection,
        ...(command.maxAutoContinuations === undefined || command.maxAutoContinuations === 0
          ? {}
          : { remainingAutoContinuations: command.maxAutoContinuations }),
        ...(command.executionTimeoutMs === undefined
          ? {}
          : { executionTimeoutMs: command.executionTimeoutMs }),
        ...(command.wakeGroup === undefined ? {} : { wakeGroup: command.wakeGroup }),
        ...(wave === undefined
          ? command.wakeGroup !== undefined
            ? { completionWake: "group_barrier" }
            : command.completionWake === undefined
              ? {}
              : { completionWake: command.completionWake }
          : { completionWake: "wave_barrier", ...wave }),
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const taskNode: OrchestrationV2ExecutionNode = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const taskTurnItem: OrchestrationV2TurnItem = {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "running",
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId,
        prompt: command.task,
        result: null,
      };
      const emitEvent = emit(events, command);

      yield* emitEvent({
        type: "thread.created",
        threadId: childThreadId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        ...(contextForkPin == null ? {} : { forkSourceRunIds: contextForkPin.runIds }),
        payload: childThread,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskNode,
      });
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: capSubagentForStorage(task),
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: capTurnItemForStorage(taskTurnItem),
      });

      const childMessageCommand = {
        type: "message.dispatch",
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        commandId: command.commandId,
        threadId: childThreadId,
        senderThreadId: command.parentThreadId,
        messageId: childMessageId,
        text: command.task,
        ...(command.outputSchema === undefined ? {} : { outputSchema: command.outputSchema }),
        attachments: [],
        modelSelection: command.modelSelection,
        dispatchMode:
          workspaceStrategy === undefined
            ? { type: "start_immediately" }
            : { type: "defer_start", workspaceStrategy },
      } satisfies Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      yield* dispatchMessage(
        childMessageCommand,
        events,
        effects,
        command.outputSchema === undefined ? undefined : taskNodeId,
      );

      const childProjection = yield* getProjectionWithPendingEvents(childThreadId, events);
      const childRun = childProjection.runs[0];
      if (childRun === undefined) {
        return yield* reject(
          command,
          "invalid",
          `Delegated child thread ${childThreadId} did not create a run.`,
        );
      }
      const spawnTransferId = yield* mapDispatchError(command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: command.parentThreadId,
          targetThreadId: childThreadId,
          type: "subagent_spawn",
        }),
      );
      const spawnTransfer: OrchestrationV2ContextTransfer = {
        id: spawnTransferId,
        type: "subagent_spawn",
        sourceThreadId: command.parentThreadId,
        targetThreadId: childThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(parentProjection, parentRun),
          turnItemId: taskTurnItemId,
        },
        basePoint: null,
        sourceProviderInstanceId: parentRun.providerInstanceId,
        targetProviderInstanceId: command.modelSelection.instanceId,
        targetRunId: childRun.id,
        status: "consumed",
        resolution: null,
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      if (contextForkSource != null) {
        const { runs } = yield* projectionStore
          .getThreadRecords(command.parentThreadId, ["runs"], {
            runIds: [contextForkSource.runId],
          })
          .pipe(mapDispatchError(command));
        const transferId = yield* mapDispatchError(command)(
          idAllocator.allocate.contextTransfer({
            sourceThreadId: command.parentThreadId,
            targetThreadId: childThreadId,
            type: "fork",
          }),
        );
        yield* emitEvent({
          type: "context-transfer.created",
          threadId: childThreadId,
          runId: childRun.id,
          providerInstanceId: command.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...spawnTransfer,
            id: transferId,
            type: "fork",
            mode: "delegated_portable",
            sourcePoint: contextForkSource,
            sourceProviderInstanceId: runs[0]?.providerInstanceId ?? null,
            status: "pending",
            consumedAt: null,
          },
        });
      }
      if (wave !== undefined) {
        yield* emitEvent({
          type: "wave.member.launched",
          threadId: command.parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: {
            waveId: wave.waveId,
            seatIndex: wave.seatIndex,
            taskId: task.id,
            childThreadId,
          },
        });
      }
      if (childRun.status === "preparing" && childRun.workspacePreparation !== undefined) {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:prepare`,
            commandId: command.commandId,
            threadId: childThreadId,
            request: { type: "run.workspace.prepare" as const, runId: childRun.id },
          },
        ]);
      }
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: childThreadId,
        runId: childRun.id,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: spawnTransfer,
      });
    },
  );

  const isResumablePauseSourceStatus = (
    reason: NonNullable<OrchestrationV2Subagent["pause"]>["reason"],
    status: OrchestrationV2Run["status"] | undefined,
  ) =>
    reason === "execution_timeout"
      ? status === "interrupted" || status === "cancelled"
      : status === "failed";

  const resolveResumablePauseSession = Effect.fn("Orchestrator.resolveResumablePauseSession")(
    function* (input: {
      readonly childThreadId: ThreadId;
      readonly reason: NonNullable<OrchestrationV2Subagent["pause"]>["reason"];
      readonly source: OrchestrationV2Run | undefined;
      readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
      readonly persistedSessions?: ReadonlyArray<OrchestrationV2ProviderSession>;
      readonly requiredNativeSessionId?: string | null;
    }) {
      const { source, reason } = input;
      if (source === undefined || !isResumablePauseSourceStatus(reason, source.status)) {
        return null;
      }
      const providerThread = input.providerThreads.find(
        (thread) => thread.id === source.providerThreadId,
      );
      const nativeId = providerThread?.nativeThreadRef?.nativeId ?? null;
      if (
        providerThread === undefined ||
        nativeId === null ||
        providerThread.status === "closed" ||
        providerThread.status === "archived" ||
        (input.requiredNativeSessionId !== undefined && nativeId !== input.requiredNativeSessionId)
      ) {
        return null;
      }
      if (providerThread.providerSessionId !== null) {
        const liveSession = yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(liveSession) && liveSession.value.canResumeAfterRestart === false) {
          return null;
        }
        const sessions =
          input.persistedSessions ??
          (yield* projectionStore.getThreadRecords(input.childThreadId, ["providerSessions"]).pipe(
            Effect.map((records) => records.providerSessions),
            Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2ProviderSession>),
          ));
        const persistedSession = sessions.find(
          (session) => session.id === providerThread.providerSessionId,
        );
        if (persistedSession?.capabilities.sessions.canResumeSessionAfterRestart === false) {
          return null;
        }
      }
      return nativeId;
    },
  );

  const dispatchDelegatedTaskResume = Effect.fn("Orchestrator.dispatchDelegatedTaskResume")(
    function* (
      command: Extract<OrchestratorDispatchCommand, { type: "thread.delegatedTask.resume" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const refuse = (reason: DispatchRejectionReason, cause: string) =>
        reject(command, reason, cause);
      const parent = yield* projectionStore
        .getThreadRecords(command.threadId, ["subagents"], {
          subagentIds: [command.taskId],
        })
        .pipe(mapDispatchError(command));
      const row = parent.subagents.find((task) => task.id === command.taskId);
      const task = row?.origin === "app_owned" ? row : undefined;
      const lifecycle = task === undefined ? undefined : decodeDelegatedTaskRow(task);
      if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null)
        return yield* refuse(
          "invalid",
          "This thread no longer owns the requested paused task run.",
        );
      if (task === undefined)
        return yield* refuse("not_found", "This task is not a delegated task of this thread.");
      if (task.childThreadId == null || task.childThreadId === command.threadId)
        return yield* refuse("not_found", "This task has no child thread here to continue.");
      const { expectedSourceRunId } = command;
      if (lifecycle?._tag === "Settled") {
        // The durable outcome decides; a disposed delivery alone is not Stop evidence.
        const state = {
          cancelled: "was cancelled",
          rolled_back: "was rolled back",
          interrupted: lifecycle.cancelledRunId !== null ? "was stopped" : "was interrupted",
          completed: "completed",
          failed: "failed",
        }[lifecycle.outcome];
        return yield* refuse(
          "invalid",
          `This task ${state} and is not paused, so it cannot be resumed.`,
        );
      }
      if (lifecycle?._tag === "Active" || lifecycle?._tag === "StoppingForTimeout") {
        return yield* refuse(
          "busy",
          lifecycle.lastPause?.sourceRunId === expectedSourceRunId
            ? "This task already continued from that pause and is running. Check it with task_status."
            : "This task is running, not paused. Check it with task_status.",
        );
      }
      if (lifecycle?._tag === "Cancelling")
        return yield* refuse("busy", "This task is being cancelled.");
      if (lifecycle?._tag === "Paused") {
        if (lifecycle.pause.sourceRunId !== expectedSourceRunId) {
          return yield* refuse(
            "conflict",
            `This task is paused at run ${lifecycle.pause.sourceRunId}, not ${expectedSourceRunId}. Check it with task_status, then pass expectedSourceRunId ${lifecycle.pause.sourceRunId}.`,
          );
        }
      } else
        return yield* refuse(
          "invalid",
          "This thread no longer owns the requested paused task run.",
        );
      const { pause } = lifecycle;

      if (task.runId !== null && (yield* stopReachedRun(command, command.threadId, task.runId))) {
        return yield* refuse("invalid", "The parent has stopped this delegation.");
      }

      if (task.waveId !== undefined && eventSink.waves !== undefined) {
        const wave = yield* eventSink.waves
          .find(command.threadId, { waveId: task.waveId })
          .pipe(mapDispatchError(command));
        if (wave !== undefined && (wave.status === "stopping" || wave.status === "settled")) {
          return yield* refuse("invalid", "The owning wave is stopping or has already settled.");
        }
      }

      const child = yield* projectionStore
        .getThreadRecords(task.childThreadId, [
          "runs",
          "providerThreads",
          "providerSessions",
          "attempts",
        ])
        .pipe(mapDispatchError(command));
      if (
        child.thread.deletedAt !== null ||
        child.thread.lineage.parentThreadId !== command.threadId ||
        child.thread.lineage.relationshipToParent !== "subagent"
      )
        return yield* refuse("invalid", "This thread no longer owns the delegated child.");
      if (child.thread.worktreeCleanupState !== undefined)
        return yield* refuse("busy", "The delegated child workspace is fenced for cleanup.");
      // Automatic recovery must not undo a Stop that reached the capped run; the parent's own
      // task_resume stays its decision.
      if (
        command.automatic === true &&
        (yield* stopReachedRun(command, task.childThreadId, pause.sourceRunId))
      )
        return yield* refuse(
          "invalid",
          "Stop reached the paused run, so it does not continue automatically.",
        );

      const source = child.runs.find((run) => run.id === pause.sourceRunId);
      const startedModes =
        pause.startedModes ??
        child.attempts.find((attempt) => attempt.id === source?.activeAttemptId)?.startedModes ??
        unrecordedContinuationModes;
      const mode =
        exceededDispatchModeLimit(parent.thread, child.thread) ??
        exceededDispatchModeLimit(startedModes, child.thread);
      if (mode !== undefined) {
        return yield* new OrchestratorThreadAboveModeLimitError({
          commandId: command.commandId,
          threadId: child.thread.id,
          mode,
          runtimeMode: child.thread.runtimeMode,
          interactionMode: child.thread.interactionMode,
        });
      }
      yield* refuseAboveDispatchModeLimit(command, child.thread.id, child.thread);
      const resumed = transitionDelegatedTask(
        lifecycle,
        {
          _tag: "Resume",
          sourceRunId: command.expectedSourceRunId,
          automatic: command.automatic === true,
        },
        { childActive: child.runs.some(isActiveRun) },
      );
      if (resumed._tag !== "Next")
        return yield* refuse(
          "invalid",
          resumed._tag === "Rejected"
            ? resumed.reason
            : "This thread no longer owns the requested paused task run.",
        );
      const resumableNativeSessionId = yield* resolveResumablePauseSession({
        childThreadId: task.childThreadId,
        reason: pause.reason,
        source,
        providerThreads: child.providerThreads,
        persistedSessions: child.providerSessions,
        requiredNativeSessionId: pause.requiredNativeSessionId,
      });
      if (source === undefined || resumableNativeSessionId === null)
        return yield* refuse(
          "invalid",
          "The paused task's original native session is unavailable.",
        );

      const settings = yield* serverSettings.getSettings.pipe(mapDispatchError(command));
      if (
        !resolveProjectProviderInstanceEnabled(
          settings,
          child.thread.projectId,
          source.providerInstanceId,
        )
      )
        return yield* refuse("invalid", "The paused task's provider is disabled for this project.");

      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: child.thread.id,
          messageId: MessageId.make(`message:${command.commandId}`),
          text: command.prompt ?? "Continue the delegated task from where you stopped.",
          attachments: [],
          modelSelection: source.modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: command.automatic === true ? "system" : "agent",
          creationSource: "server",
          turnLimitContinuation: {
            taskId: task.id,
            sourceRunId: pause.sourceRunId,
            requiredNativeSessionId: resumableNativeSessionId,
            startedModes,
          },
        },
        events,
        effects,
      );
      const created = (yield* Ref.get(events)).find(({ type }) => type === "run.created");
      if (
        created?.type !== "run.created" ||
        created.payload.requiredNativeSessionId !== pause.requiredNativeSessionId
      )
        return yield* refuse(
          "invalid",
          "The delegated continuation could not schedule a run in its original session.",
        );

      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        occurredAt: now,
        // TaskTimeouts applies the fresh budget from the retained timeout pause in this event.
        payload: encodeDelegatedTaskLifecycle(resumed.next, { ...task, updatedAt: now }),
      });
    },
  );

  return {
    dispatchDelegatedTaskRequest,
    dispatchDelegatedTaskResume,
    resolveResumablePauseSession,
  };
};

export type DelegatedTaskDispatch = ReturnType<typeof makeDelegatedTaskDispatch>;
