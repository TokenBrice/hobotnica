import {
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  CommandId,
  type ThreadId,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
} from "@hobotnica/contracts";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
} from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@hobotnica/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { recordThreadOpen } from "../../lib/paletteSearch.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import { DispatchModeLimit } from "../DispatchModeLimit.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { queuedRunsInDeliveryOrder } from "../QueuedRunOrder.ts";
import { planThreadDeletion } from "../ThreadDeletion.ts";
import { forkableSourceRunStatusError, isForkableSourceRunStatus } from "../ThreadForkService.ts";
import { withoutGuestAttribution } from "../guestAttribution.ts";
import {
  listWorktreeSharers,
  shellBlocksCleanup,
  worktreePathsOverlapLexical,
} from "../worktreeSharers.ts";
import { threadLockHeld, type OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import { decodeDelegatedTaskRow, lifecycleHasActiveWork } from "./delegatedTaskReducer.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAlreadyExistsError,
  reject,
} from "./errors.ts";
import {
  contextSourcePointForRun,
  providerThreadForRun,
  providerTurnForRun,
  runForSourcePoint,
  withPullRequestWatch,
  type OrchestratorDispatchCommand,
  queuedRunModelSelection,
  usageLimitHoldsQueue,
  withoutChiefOfStaffScope,
  worktreeSetupPending,
} from "./helpers.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { RunControl } from "./runControl.ts";
import type { RuntimeRequestCommands } from "./runtimeRequestCommands.ts";
import type { ThreadLifecycleMutation, ThreadMutationDispatch } from "./threadMutationTypes.ts";
import {
  type ThreadRuntimeConfigCommands,
  liveProviderSessions,
} from "./threadRuntimeConfigCommands.ts";

/** How long automatic settlement waits for a queued turn to start. */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;

// A later command for the first message would leave the new thread committed with no run,
// and every client would show it idle until that command landed.
function threadCreateInitialMessage(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: command.modelSelection,
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

function unsettledThread(
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
  unsettledAt: DateTime.Utc | null = now,
): OrchestrationV2AppThread {
  const alreadyPinnedActive = thread.settledOverride === "active";
  return {
    ...thread,
    settledOverride: "active",
    settledAt: null,
    unsettledAt: alreadyPinnedActive ? (thread.unsettledAt ?? null) : unsettledAt,
    updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
  };
}

/** Why a thread cannot be Chief of Staff, or null when it can. */
function chiefOfStaffProblem(thread: OrchestrationV2AppThread): string | null {
  if (thread.deletedAt !== null) return "is deleted.";
  if (thread.archivedAt !== null) return "is archived.";
  if (isDelegatedAppThread(thread)) {
    return "is a subagent and cannot be Chief of Staff.";
  }
  if (thread.lineage.sideChat === true) return "is a side chat and cannot be Chief of Staff.";
  if (thread.lineage.workflowStep === true) {
    return "is a workflow step and cannot be Chief of Staff.";
  }
  return null;
}

export function isActiveChiefOfStaff(
  caller: Pick<OrchestrationV2ThreadShell, "deletedAt" | "archivedAt" | "chiefOfStaffScope"> | null,
): boolean {
  return (
    caller !== null &&
    caller.deletedAt === null &&
    caller.archivedAt === null &&
    (caller.chiefOfStaffScope === "project" || caller.chiefOfStaffScope === "global")
  );
}

export function hasWorkBlockingCleanup(
  records: Pick<OrchestrationV2ThreadProjection, "runs" | "runtimeRequests" | "subagents">,
): boolean {
  return (
    records.runs.some((run) => run.status === "queued" || isActiveRun(run)) ||
    records.runtimeRequests.some(({ status }) => status === "pending") ||
    records.subagents.some((task) => lifecycleHasActiveWork(decodeDelegatedTaskRow(task)))
  );
}

/** Whether a parent's task row is unsettled or can still resume its child. */
function taskHoldsChild(task: OrchestrationV2Subagent): boolean {
  const lifecycle = decodeDelegatedTaskRow(task);
  if (lifecycle._tag !== "Unrecognized") return lifecycle._tag !== "Settled";
  // Legacy rows can retain a resumable pause or pending auto-resume even in a terminal status.
  const { status, workState, cancelledRunId, pause, autoResumePending } = lifecycle.raw;
  return (
    workState === "paused" ||
    autoResumePending === true ||
    status === "idle" ||
    isOrchestrationV2WorkActive(status) ||
    (cancelledRunId === undefined &&
      pause?.canContinueInSession === true &&
      pause.remainingContinuations > 0)
  );
}

/** Whether an app-owned parent task row is affirmatively settled. */
function appOwnedTaskSettled(task: OrchestrationV2Subagent): boolean {
  return decodeDelegatedTaskRow(task)._tag === "Settled";
}

/** Whether a provider-native task row is affirmatively settled or resting as idle. */
function nativeTaskSettledOrIdle(task: OrchestrationV2Subagent): boolean {
  const lifecycle = decodeDelegatedTaskRow(task);
  return (
    lifecycle._tag === "Settled" || (lifecycle._tag === "Active" && lifecycle.status === "idle")
  );
}

export interface ThreadLifecycleCommandsDeps
  extends
    Pick<
      OrchestratorServices,
      | "effectOutbox"
      | "eventSink"
      | "idAllocator"
      | "projectionStore"
      | "providerSessions"
      | "threadForkService"
      | "worktreeSetupTracker"
    >,
    Pick<
      OrchestratorCore,
      | "appOwnedSubagentParentThreadId"
      | "emit"
      | "findOtherChiefOfStaffHolders"
      | "findThread"
      | "loadProjectionForCommand"
      | "mapDispatchError"
    >,
    Pick<
      RunControl,
      "closePendingLinkRequests" | "dispatchQueuedRunCancel" | "refuseAboveDispatchModeLimit"
    >,
    Pick<MessageDispatch, "dispatchMessage">,
    Pick<RuntimeRequestCommands, "dispatchRuntimeRequestRespond">,
    Pick<ThreadRuntimeConfigCommands, "detachProviderSessions">,
    Pick<ThreadMutationDispatch, "dispatchThreadMutation"> {}

/** Creating, visiting, settling, forking, cleaning up and deleting threads. */
export const makeThreadLifecycleCommands = (ctx: ThreadLifecycleCommandsDeps) => {
  const {
    appOwnedSubagentParentThreadId,
    closePendingLinkRequests,
    detachProviderSessions,
    dispatchMessage,
    dispatchQueuedRunCancel,
    dispatchRuntimeRequestRespond,
    dispatchThreadMutation,
    effectOutbox,
    emit,
    eventSink,
    findOtherChiefOfStaffHolders,
    findThread,
    idAllocator,
    loadProjectionForCommand,
    mapDispatchError,
    projectionStore,
    providerSessions,
    refuseAboveDispatchModeLimit,
    threadForkService,
    worktreeSetupTracker,
  } = ctx;

  const dispatchThreadCreate = Effect.fn("orchestrationV2.dispatch.threadCreate")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": command.threadId,
      "orchestration_v2.driver": command.modelSelection.instanceId,
    });

    // Tombstones reserve their ids too; recreating one would overwrite its history.
    const existing = yield* findThread(command.threadId);
    if (existing !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const thread: OrchestrationV2AppThread = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      id: command.threadId,
      projectId: command.projectId,
      title: command.title,
      ...(command.titleRenamed === true ? { titleRenamed: true } : {}),
      providerInstanceId: command.modelSelection.instanceId,
      modelSelection: command.modelSelection,
      runtimeMode: command.runtimeMode,
      interactionMode: command.interactionMode,
      branch: command.branch,
      worktreePath: command.worktreePath,
      activeProviderThreadId: null,
      pullRequests: [],
      ...(command.linkOrigin === undefined ? {} : { linkOrigin: command.linkOrigin }),
      // Only stamped work names a remote parent, so a client cannot claim one.
      ...(command.linkOrigin === undefined || command.delegatedFrom === undefined
        ? {}
        : { delegatedFrom: command.delegatedFrom }),
      ...(command.launchedByThreadId === undefined
        ? {}
        : { launchedByThreadId: command.launchedByThreadId }),
      ...(command.workflowRun === undefined ? {} : { workflowRun: command.workflowRun }),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: command.threadId,
        ...(command.workflowRun === undefined ? {} : { workflowStep: true }),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    yield* emitEvent({
      type: "thread.created",
      threadId: command.threadId,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
      payload: thread,
    });
    if (command.importedNativeThread !== undefined) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: command.importedNativeThread.ref.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.providerThread({
            driver: command.importedNativeThread.ref.driver,
            providerInstanceId: command.modelSelection.instanceId,
            nativeThreadId: command.importedNativeThread.ref.nativeId,
          }),
          driver: command.importedNativeThread.ref.driver,
          providerInstanceId: command.modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: command.threadId,
          ownerNodeId: null,
          nativeThreadRef: command.importedNativeThread.ref,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          contextUsage: null,
          nativeMetadata: command.importedNativeThread.metadata ?? null,
          goal: null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
  });

  const createThread = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    yield* dispatchThreadCreate(command, events);
    const initialMessage = threadCreateInitialMessage(command);
    return initialMessage === undefined
      ? undefined
      : yield* dispatchMessage(withoutGuestAttribution(initialMessage), events, effects);
  });

  const dispatchThreadVisit = Effect.fn("orchestrationV2.dispatch.threadVisit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.visit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) {
      return yield* reject(command, "not_found", `Thread ${command.threadId} is deleted.`);
    }
    const visitedAt = DateTime.make(command.visitedAt);
    if (Option.isNone(visitedAt)) {
      return yield* reject(
        command,
        "invalid",
        `Thread ${command.threadId} visit time ${command.visitedAt} is not a valid timestamp.`,
      );
    }
    const movesForward =
      thread.lastVisitedAt === null ||
      DateTime.toEpochMillis(visitedAt.value) > DateTime.toEpochMillis(thread.lastVisitedAt);
    const occurredAt = yield* DateTime.now;
    // Opens are timed by the server clock so devices with skewed clocks agree.
    const opens = command.opened
      ? recordThreadOpen(
          thread.opens ?? null,
          DateTime.toEpochMillis(occurredAt),
          command.searchQuery,
        )
      : null;
    if (!movesForward && opens === null) return;
    // Viewing a thread changes read state only. Loading its transcript, bumping
    // updatedAt, or copying the thread into the event makes a read receipt scale with it.
    yield* emit(
      events,
      command,
    )({
      type: "thread.visit-recorded",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt,
      payload: {
        lastVisitedAt: movesForward ? visitedAt.value : thread.lastVisitedAt,
        ...(opens ? { opens } : {}),
      },
    });
  });

  /** The caller holds the locks of the target and of every holder it replaces. */
  const dispatchChiefOfStaffSet = Effect.fn("orchestrationV2.dispatch.chiefOfStaffSet")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.chief-of-staff.set" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { scope, threadId } = command;
    const thread = yield* findThread(threadId);
    if (thread === null) {
      return yield* reject(command, "invalid", `Thread ${threadId} does not exist.`);
    }
    const problem = chiefOfStaffProblem(thread);
    if (problem !== null) {
      return yield* reject(command, "invalid", `Thread ${threadId} ${problem}`);
    }
    const now = yield* DateTime.now;
    const publish = (
      type: "thread.unsettled" | "thread.chief-of-staff-updated",
      payload: OrchestrationV2AppThread,
    ) =>
      emit(
        events,
        command,
      )({
        type,
        threadId: payload.id,
        providerInstanceId: payload.providerInstanceId,
        occurredAt: now,
        payload,
      });
    const updatedAt = (current: OrchestrationV2AppThread) =>
      (current.chiefOfStaffScope ?? null) === scope ? current.updatedAt : now;

    if (scope === null) {
      yield* publish("thread.chief-of-staff-updated", {
        ...withoutChiefOfStaffScope(thread),
        updatedAt: updatedAt(thread),
      });
      return;
    }
    const replaced = yield* findOtherChiefOfStaffHolders({
      scope,
      projectId: thread.projectId,
      threadId,
    });
    for (const holderId of replaced) {
      const previous = yield* findThread(holderId);
      if (previous === null) continue;
      yield* publish("thread.chief-of-staff-updated", {
        ...withoutChiefOfStaffScope(previous),
        updatedAt: now,
      });
    }
    let current = thread;
    if (thread.settledAt !== null || thread.settledOverride === "settled") {
      // Each event carries the whole thread, so the role update builds on the unsettled one.
      current = unsettledThread(thread, now);
      yield* publish("thread.unsettled", current);
    }
    yield* publish("thread.chief-of-staff-updated", {
      ...current,
      chiefOfStaffScope: scope,
      updatedAt: updatedAt(current),
    });
  });

  /** `thread` is the row `dispatchThreadMutation` read for this command. */
  const mutateThreadLifecycle = Effect.fnUntraced(function* (
    command: ThreadLifecycleMutation,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    if (command.type !== "thread.mark-unread" && thread.archivedAt !== null) {
      return yield* reject(command, "invalid", `Thread ${command.threadId} is archived.`);
    }
    if (command.type === "thread.active.reorder" && thread.settledOverride === "settled") {
      return yield* reject(
        command,
        "invalid",
        `Thread ${command.threadId} is not active and cannot be reordered.`,
      );
    }
    if (command.type === "thread.active.reorder" && thread.chiefOfStaffScope !== undefined) {
      return yield* reject(
        command,
        "invalid",
        "Pinned Chief of Staff threads cannot be reordered.",
      );
    }
    if (command.type === "thread.settle") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "providerThreads", "turnItems"],
        {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      if (
        command.expectedLatestRunId !== undefined &&
        projection.runs.reduce<OrchestrationV2Run | undefined>(
          (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
          undefined,
        )?.id !== command.expectedLatestRunId
      ) {
        return yield* reject(
          command,
          "conflict",
          "The thread received another run before settlement.",
        );
      }
      const queuedMessages = yield* projectionStore
        .getMessagesById(
          command.threadId,
          projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        )
        .pipe(mapDispatchError(command));
      const automaticMessageIds = new Set(
        [...queuedMessages.values()]
          .filter(
            (message) =>
              message.role === "user" &&
              (message.createdBy !== "user" ||
                message.scheduledTaskId !== undefined ||
                message.notification !== undefined ||
                message.delegatedCompletion !== undefined),
          )
          .map((message) => message.id),
      );
      const automaticQueuedRuns = projection.runs.filter(
        (run) => run.status === "queued" && automaticMessageIds.has(run.userMessageId),
      );
      const runningRunExists = projection.runs.some((run) =>
        ["preparing", "starting", "running", "waiting"].includes(run.status),
      );
      const queuedMessageExists = projection.runs.some(
        (run) => run.status === "queued" && !automaticQueuedRuns.includes(run),
      );
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const blockingRequestExists = pendingRequests.some(
        (request) => request.kind !== "user_input" || request.responseCapability.type !== "message",
      );
      // Settling detaches the provider session, which ends the work running inside it. Hold for
      // the work auto-settle waits on. Delegated tasks run in their own thread and survive.
      const awaitedSessionWorkExists =
        !runningRunExists &&
        backgroundWorkHoldsCompletion(
          derivePendingBackgroundWork({
            latestRun: projection.runs.findLast((run) => run.status !== "queued"),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems.filter(
              (item) => item.type !== "subagent" || item.origin !== "app_owned",
            ),
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
        );
      const blocker = blockingRequestExists
        ? "is waiting on an approval or question. Answer it before settling."
        : runningRunExists
          ? "is still running. Stop it before settling."
          : queuedMessageExists
            ? "has a queued message. Send it or remove it from the queue before settling."
            : awaitedSessionWorkExists
              ? "is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle."
              : null;
      if (blocker !== null) {
        return yield* reject(command, "busy", `Thread ${command.threadId} ${blocker}`);
      }

      for (const request of pendingRequests) {
        yield* dispatchRuntimeRequestRespond(
          {
            type: "runtime-request.respond",
            commandId: command.commandId,
            threadId: command.threadId,
            requestId: request.id,
            decision: "cancel",
          },
          events,
          effects,
        );
      }
      for (const run of automaticQueuedRuns) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: run.id,
          },
          events,
          "cohort",
        );
      }
    }

    // Settle stops idle background work; serialized commands prevent starts racing detach.
    // Settlement rejects active or blocked runs.
    const liveSessions =
      command.type === "thread.settle"
        ? liveProviderSessions(
            (yield* projectionStore
              .getThreadProviderContext(command.threadId)
              .pipe(mapDispatchError(command))).providerSessions,
          )
        : [];

    const now = yield* DateTime.now;
    let restoredUnsettledAt: DateTime.Utc | null | undefined;
    if (command.type === "thread.unsettle" && command.restoreUnsettledAt !== undefined) {
      const parsed =
        command.restoreUnsettledAt === null
          ? Option.some(null)
          : DateTime.make(command.restoreUnsettledAt);
      if (Option.isNone(parsed)) {
        return yield* reject(
          command,
          "invalid",
          `Thread ${command.threadId} unsettle anchor ${command.restoreUnsettledAt} is not a valid time.`,
        );
      }
      restoredUnsettledAt = parsed.value;
    }
    let markUnreadVisitedAt: DateTime.Utc | null = null;
    if (command.type === "thread.mark-unread") {
      const shell = yield* projectionStore
        .getThreadShell(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const latestRunCompletedAt = shell?.latestRunCompletedAt ?? null;
      if (latestRunCompletedAt === null) {
        return yield* reject(
          command,
          "invalid",
          `Thread ${command.threadId} has no completed run to mark unread.`,
        );
      }
      markUnreadVisitedAt = DateTime.subtract(latestRunCompletedAt, { milliseconds: 1 });
    }
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.settle": {
          const alreadySettled = thread.settledOverride === "settled" && thread.settledAt !== null;
          return {
            ...thread,
            settledOverride: "settled",
            settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
            // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
            limitRecovery: thread.limitRecovery
              ? { ...thread.limitRecovery, autoResume: false }
              : thread.limitRecovery,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            unsettledAt: null,
            activeOrderKey: null,
            updatedAt: alreadySettled ? thread.updatedAt : now,
          };
        }
        case "thread.unsettle":
          return unsettledThread(thread, now, restoredUnsettledAt);
        case "thread.auto-settle.set": {
          const unchanged = command.enabled === (thread.autoSettleDisabledAt == null);
          return {
            ...thread,
            autoSettleDisabledAt: command.enabled ? null : (thread.autoSettleDisabledAt ?? now),
            updatedAt: unchanged ? thread.updatedAt : now,
          };
        }
        case "thread.active.reorder": {
          return {
            ...thread,
            activeOrderKey: command.orderKey,
            updatedAt: thread.updatedAt,
          };
        }
        case "thread.mark-unread":
          return { ...thread, lastVisitedAt: markUnreadVisitedAt };
      }
    })();
    const eventType = (() => {
      switch (command.type) {
        case "thread.settle":
          return "thread.settled" as const;
        case "thread.unsettle":
          return "thread.unsettled" as const;
        case "thread.auto-settle.set":
          return "thread.auto-settle-set" as const;
        case "thread.active.reorder":
          return "thread.active-reordered" as const;
        case "thread.mark-unread":
          return "thread.marked-unread" as const;
      }
    })();
    yield* emit(
      events,
      command,
    )({
      type: eventType,
      threadId: command.threadId,
      providerInstanceId: updatedThread.providerInstanceId,
      occurredAt: now,
      payload: updatedThread,
    });

    if (command.type === "thread.settle") {
      yield* closePendingLinkRequests({ command, events, threadId: command.threadId, now });
    }

    yield* detachProviderSessions(command, liveSessions, "Thread settled.", now, events, effects);
    if (command.type === "thread.settle" && updatedThread.settledAt !== null) {
      const settledAtMs = DateTime.toEpochMillis(updatedThread.settledAt);
      if (thread.settledAt === null || DateTime.toEpochMillis(thread.settledAt) !== settledAtMs) {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:thread.settle-cleanup:${command.threadId}:${settledAtMs}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "thread.settle-cleanup", settledAtMs },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
    }
  });

  const dispatchThreadAutoSettle = Effect.fnUntraced(function* (
    command: Extract<OrchestratorDispatchCommand, { readonly type: "thread.auto-settle" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    // Recheck live state; changes and explicit overrides take precedence over the sweep snapshot.
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (
      thread.settledOverride !== null ||
      thread.autoSettleDisabledAt != null ||
      DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt) ||
      (command.observedSequence !== undefined &&
        (yield* eventSink
          .latestSequence({ threadId: command.threadId })
          .pipe(mapDispatchError(command))) > command.observedSequence)
    ) {
      return yield* reject(
        command,
        "conflict",
        `Thread ${command.threadId} changed before automatic settlement.`,
      );
    }
    if (thread.chiefOfStaffScope !== undefined) {
      return yield* reject(
        command,
        "conflict",
        `Thread ${command.threadId} is Chief of Staff and does not settle automatically.`,
      );
    }
    // The completion reaction starts or holds the queue just after a run ends; settling
    // first would cancel an automatic wake it was about to start.
    const { runs } = yield* loadProjectionForCommand(command, ["runs"]);
    const endedAt = latestExecutedRun(runs)?.completedAt;
    if (
      endedAt != null &&
      runs.some((run) => run.status === "queued") &&
      Math.abs(DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(endedAt)) <
        QUEUED_TURN_START_GRACE_MS
    ) {
      return yield* reject(
        command,
        "busy",
        `Thread ${command.threadId} has a queued run that may still start.`,
      );
    }
    yield* dispatchThreadMutation(
      {
        type: "thread.settle",
        commandId: command.commandId,
        threadId: command.threadId,
        ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
      },
      events,
      effects,
    );
  });

  /** `sideChatIds` are the live side chats this delete cascades to; the caller holds their locks. */
  const planThreadDelete = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.delete" }>,
    sideChatIds: ReadonlyArray<ThreadId>,
  ) {
    const now = yield* DateTime.now;
    const modeLimit = yield* DispatchModeLimit;
    const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
      deletion: typeof command,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(deletion.threadId, [
          "runs",
          "attempts",
          "nodes",
          "runtimeRequests",
          "subagents",
          "providerSessions",
        ])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
          ),
        );
      return yield* mapDispatchError(command)(
        planThreadDeletion({
          command: deletion,
          projection,
          attachmentIds: yield* projectionStore
            .getThreadAttachmentIds(deletion.threadId)
            .pipe(mapDispatchError(command)),
          modeLimit,
          now,
          idAllocator,
        }),
      );
    });
    // Checked under the thread lock: a message sent since the client looked keeps the thread.
    if (command.onlyIfUnused === true) {
      const usage = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "messages"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (usage.runs.length > 0 || usage.messages.length > 0) {
        return { events: [], effects: [] };
      }
    }
    // The dispatch wrapper holds each side chat's lock, so none can commit after this plan.
    const plans = [
      yield* planDeletion(command),
      ...(yield* Effect.forEach(sideChatIds, (threadId) =>
        planDeletion({
          ...command,
          commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
          threadId,
        }),
      )),
    ];
    return {
      events: plans.flatMap((plan) => plan.events),
      effects: plans.flatMap((plan) => plan.effects),
      // A continuation would hold off the purge, and a late title would bring text back.
      cancelUnsettledEffects: {
        effectTypes: ["provider-runtime.continue", "thread-title.generate"] as const,
        reason: "Thread deleted.",
      },
    };
  });

  type WorktreeCleanupRecordCommand = Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "thread.worktree-cleanup.record" }
  >;

  const tasksOf = (command: WorktreeCleanupRecordCommand, parentId: ThreadId) =>
    projectionStore.getThreadRecords(parentId, ["subagents"]).pipe(
      mapDispatchError(command),
      Effect.map(({ subagents }) => subagents),
    );

  /** Read under the thread's lock, so work found missing here cannot start before the fence. */
  const threadBlocksCleanup = Effect.fnUntraced(function* (
    command: WorktreeCleanupRecordCommand,
    shell: OrchestrationV2ThreadShell,
  ) {
    if (shellBlocksCleanup(shell)) return true;
    const records = yield* projectionStore
      .getThreadRecords(shell.id, ["runs", "runtimeRequests", "subagents", "providerSessions"])
      .pipe(mapDispatchError(command));
    return (
      hasWorkBlockingCleanup(records) ||
      (yield* effectOutbox.hasUnsettledWork(shell.id).pipe(mapDispatchError(command))) ||
      (yield* worktreeSetupTracker.workspaceIsHeld(shell.id)) ||
      (yield* Effect.filter(records.providerSessions, ({ id }) => providerSessions.isLive(id)))
        .length > 0
    );
  });

  /** Whether an ancestor outside the checkout can still wake an idle native child. */
  const ancestorCanWakeNativeChild = Effect.fnUntraced(function* (
    command: WorktreeCleanupRecordCommand,
    ancestorId: ThreadId,
  ) {
    const records = yield* projectionStore
      .getThreadRecords(ancestorId, ["runs", "providerSessions"])
      .pipe(mapDispatchError(command));
    return (
      records.runs.some((run) => run.status === "queued" || isActiveRun(run)) ||
      (yield* effectOutbox.hasUnsettledWork(ancestorId).pipe(mapDispatchError(command))) ||
      (yield* Effect.filter(records.providerSessions, ({ id }) => providerSessions.isLive(id)))
        .length > 0
    );
  });

  const dispatchWorktreeCleanupRecord = Effect.fnUntraced(function* (
    command: WorktreeCleanupRecordCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const owner = yield* appOwnedSubagentParentThreadId(command.threadId).pipe(
      mapDispatchError(command),
    );
    const shell = yield* projectionStore
      .getThreadShell(command.threadId)
      .pipe(mapDispatchError(command));
    if (owner !== command.parentThreadId) {
      if (
        shell === null ||
        shell.deletedAt !== null ||
        shell.launchedByThreadId !== command.parentThreadId ||
        shell.lineage.relationshipToParent !== null ||
        shell.chiefOfStaffScope !== undefined
      )
        return yield* reject(command, "invalid", "The caller does not own this worktree.");
      // A demoted launcher can record progress or completion for an existing pending fence,
      // but never open a new fence or retire additional sharers.
      if (
        (shell.worktreeCleanupState?.status !== "pending" || command.retireSharers === true) &&
        !isActiveChiefOfStaff(yield* findThread(command.parentThreadId))
      )
        return yield* reject(
          command,
          "invalid",
          "Only an active Chief of Staff can start cleanup.",
        );
    }
    if (
      shell === null ||
      shell.worktreePath !== command.expectedWorktreePath ||
      shell.branch !== command.expectedBranch ||
      shell.linkOrigin !== undefined ||
      shell.delegatedFrom !== undefined
    )
      return yield* reject(command, "conflict", "The child workspace changed.");
    const { worktreeCleanupState: previous } = shell;
    if (
      (previous === undefined && command.state.status !== "pending") ||
      previous?.status === "completed" ||
      (previous !== undefined &&
        (previous.root !== command.state.root ||
          previous.deleteBranch !== command.state.deleteBranch))
    ) {
      return yield* reject(command, "conflict", "The cleanup state changed.");
    }
    if (
      owner === command.parentThreadId &&
      (yield* tasksOf(command, command.parentThreadId)).some(
        (task) => task.childThreadId === command.threadId && taskHoldsChild(task),
      )
    )
      return yield* reject(
        command,
        "busy",
        "The parent still has a paused or active task for this child.",
      );
    if (yield* threadBlocksCleanup(command, shell))
      return yield* reject(command, "busy", "The child still has active or pending work.");

    const sharersToFence: Array<ThreadId> = [];
    if (command.retireSharers === true) {
      const { sharers, hasOtherBinding } = yield* listWorktreeSharers(projectionStore, {
        id: command.threadId,
        worktreePath: command.expectedWorktreePath,
      }).pipe(mapDispatchError(command));
      if (hasOtherBinding)
        return yield* reject(command, "busy", "Another thread binds this worktree.");
      const sharerIds = new Set(sharers.map(({ shell: sharer }) => sharer.id));
      const allBindings = yield* projectionStore
        .getThreadWorktreePaths({ includeArchived: true })
        .pipe(mapDispatchError(command));
      if (
        allBindings.some(
          (binding) =>
            binding.threadId !== command.threadId &&
            !sharerIds.has(binding.threadId) &&
            worktreePathsOverlapLexical(command.expectedWorktreePath, binding.worktreePath),
        )
      )
        return yield* reject(command, "busy", "Another thread binds this worktree.");
      const siblings = new Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>();
      const ancestorBlocked = new Map<ThreadId, boolean>();
      for (const { shell: sharer, ancestors } of sharers) {
        const alreadyFenced = sharer.worktreeCleanupState !== undefined;
        // Every sharer and intermediate ancestor must be locked before checking tasks and sessions.
        if (!alreadyFenced && !(yield* threadLockHeld(sharer.id)))
          return yield* reject(
            command,
            "busy",
            `Subagent ${sharer.id} shares this worktree and still has active or pending work.`,
          );
        for (const ancestorId of ancestors) {
          if (!(yield* threadLockHeld(ancestorId)))
            return yield* reject(
              command,
              "busy",
              `Subagent ${sharer.id} shares this worktree and still has active or pending work.`,
            );
        }
        const parentId = sharer.lineage.parentThreadId!;
        const tasks = siblings.get(parentId) ?? (yield* tasksOf(command, parentId));
        siblings.set(parentId, tasks);
        const matchingTasks = tasks.filter((task) => task.childThreadId === sharer.id);
        if (!alreadyFenced) {
          if (yield* threadBlocksCleanup(command, sharer))
            return yield* reject(
              command,
              "busy",
              `Subagent ${sharer.id} shares this worktree and still has active or pending work.`,
            );
          if (
            matchingTasks.length === 0 ||
            matchingTasks.some((task) =>
              task.origin === "app_owned"
                ? !appOwnedTaskSettled(task)
                : task.origin === "provider_native"
                  ? !nativeTaskSettledOrIdle(task)
                  : true,
            )
          )
            return yield* reject(
              command,
              "busy",
              `Subagent ${sharer.id} shares this worktree and still has active or pending work.`,
            );
        }
        // A provider-native child shares its ancestor's provider session: any live unfenced
        // ancestor outside the checkout could reactivate and wake it, even on retry.
        if (
          sharer.creationSource === "provider" ||
          matchingTasks.some((task) => task.origin === "provider_native")
        ) {
          for (const ancestorId of ancestors) {
            if (sharerIds.has(ancestorId)) continue;
            let blocked = ancestorBlocked.get(ancestorId);
            if (blocked === undefined) {
              const ancestor = yield* findThread(ancestorId);
              blocked =
                ancestor === null ||
                ancestor.deletedAt === null ||
                (yield* ancestorCanWakeNativeChild(command, ancestorId));
              ancestorBlocked.set(ancestorId, blocked);
            }
            if (blocked)
              return yield* reject(
                command,
                "busy",
                `Subagent ${sharer.id} shares this worktree and its parent session may still be active.`,
              );
          }
        }
        if (!alreadyFenced) sharersToFence.push(sharer.id);
      }
    } else if (previous === undefined) {
      const allBindings = yield* projectionStore
        .getThreadWorktreePaths({ includeArchived: true })
        .pipe(mapDispatchError(command));
      if (
        allBindings.some(
          (binding) =>
            binding.threadId !== command.threadId &&
            worktreePathsOverlapLexical(command.expectedWorktreePath, binding.worktreePath),
        )
      )
        return yield* reject(command, "busy", "Another thread binds this worktree.");
    }
    const occurredAt = yield* DateTime.now;
    // Removal takes the checkout from every sharer, so all retire in the commit that opens or
    // explicitly retries the fence. Progress and completion writes never add a fence.
    for (const id of sharersToFence) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.worktree-cleanup.updated",
        threadId: id,
        occurredAt,
        payload: {
          worktreeCleanupState: {
            status: "completed",
            root: command.state.root,
            deleteBranch: command.state.deleteBranch,
            checkouts: [],
            branches: [],
          },
        },
      });
    }
    yield* emit(
      events,
      command,
    )({
      type: "thread.worktree-cleanup.updated",
      threadId: command.threadId,
      occurredAt,
      payload: { worktreeCleanupState: command.state },
    });
  });

  /** Lifts the queue's holds; the dispatcher starts the next run once this commits. */
  const dispatchQueueStart = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "queued-run.start" | "queue.resume" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "turnItems", "providerSessions", "messages"],
      { turnItemTypes: ["error"], messageRoles: ["user"] },
    );
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return yield* reject(command, "invalid", `Thread ${command.threadId} is not active.`);
    }
    const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
    const selectedRun =
      selectedRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === selectedRunId && run.status === "queued");
    if (selectedRunId !== undefined) {
      const selectedMessage = projection.messages.find(
        (message) => message.id === selectedRun?.userMessageId,
      );
      if (
        selectedRun === undefined ||
        selectedMessage === undefined ||
        selectedMessage.delegatedCompletion !== undefined ||
        selectedMessage.notification !== undefined ||
        projection.runs.some(isActiveRun)
      ) {
        return yield* reject(
          command,
          "invalid",
          "A queued user message can only be sent now while the thread is stopped.",
        );
      }
    }
    const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
    if (
      usageLimitHoldsQueue(
        projection,
        nextRun === undefined
          ? projection.thread.providerInstanceId
          : queuedRunModelSelection(projection, nextRun).instanceId,
      )
    ) {
      return yield* reject(
        command,
        "invalid",
        "Continue the limited thread before resuming its queue.",
      );
    }
    if (worktreeSetupPending(projection)) {
      return yield* reject(
        command,
        "invalid",
        "Retry worktree setup or choose a workspace before resuming the queue.",
      );
    }
    const now = yield* DateTime.now;
    const queued = projection.runs.filter((run) => run.status === "queued");
    for (const run of queued) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      });
    }
    if (queued.length === 0) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
  });

  const dispatchThreadFork = Effect.fn("orchestrationV2.dispatch.threadFork")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(command.sourceThreadId, [
        "runs",
        "providerThreads",
        "providerTurns",
        "attempts",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // Read under the source's lock; validate the modes copied here, not an earlier read.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    if (sourceProjection.thread.deletedAt !== null) {
      return yield* reject(command, "not_found", `Thread ${command.sourceThreadId} was deleted.`);
    }
    if ((yield* findThread(command.targetThreadId)) !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.targetThreadId,
      });
    }

    if (sourceProjection.thread.worktreeCleanupState !== undefined) {
      return yield* reject(command, "busy", "The source worktree is fenced for cleanup.");
    }
    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);

    if (sourceRun === null) {
      return yield* reject(
        command,
        "not_found",
        `No stable source run was found for fork source ${command.sourcePoint.type}.`,
      );
    }
    if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
      return yield* reject(command, "invalid", forkableSourceRunStatusError(sourceRun));
    }
    const sourceProviderThread =
      sourceRun === null ? undefined : providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: sourceProjection.thread.id,
        targetThreadId: command.targetThreadId,
        type: "fork",
      }),
    );
    const { targetThread, transfer } = yield* threadForkService
      .plan({
        sourceProjection,
        sourceRun,
        sourceProviderThread,
        sourceTokenUsage:
          sourceRun === null
            ? undefined
            : providerTurnForRun(sourceProjection, sourceRun)?.tokenUsage,
        canonicalSourcePoint:
          sourceRun === null
            ? { threadId: sourceProjection.thread.id }
            : contextSourcePointForRun(sourceProjection, sourceRun),
        transferId,
        targetThreadId: command.targetThreadId,
        ...(command.title === undefined ? {} : { title: command.title }),
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        createdAt: now,
      })
      .pipe(mapDispatchError(command));

    yield* emitEvent({
      type: "thread.created",
      threadId: command.targetThreadId,
      providerInstanceId: targetThread.providerInstanceId,
      occurredAt: now,
      payload: targetThread,
    });
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: transfer.sourceProviderInstanceId ?? targetThread.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  return {
    createThread,
    dispatchChiefOfStaffSet,
    dispatchThreadVisit,
    mutateThreadLifecycle,
    dispatchThreadAutoSettle,
    planThreadDelete,
    dispatchWorktreeCleanupRecord,
    dispatchQueueStart,
    dispatchThreadFork,
  };
};

export type ThreadLifecycleCommands = ReturnType<typeof makeThreadLifecycleCommands>;
