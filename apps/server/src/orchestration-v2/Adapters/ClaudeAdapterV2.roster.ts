import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2PendingBackgroundTask,
} from "@hobotnica/contracts";
import * as Ref from "effect/Ref";
import type { ClaudeAgentSdkQuerySession } from "./claudeQueryRunner.ts";
import * as DateTime from "effect/DateTime";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import type { ActiveClaudeTurnContext } from "./ClaudeAdapterV2.types.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { nextClaudeGoal } from "./ClaudeAdapterV2.turn.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  isClaudeSleepTimer,
  claudePendingBackgroundTasksFromRoster,
  isClaudeBackgroundTasksChangedMessage,
  parseClaudeBackgroundTaskEntry,
  isClaudeNonSubagentTask,
  claudePendingBackgroundTask,
  claudeTaskTypeFromSdkMessage,
} from "./ClaudeAdapterV2.background.ts";
import { firstStringInputField } from "./ClaudeAdapterV2.tools.ts";

export function makeClaudeRoster(ctx: ClaudeSessionContext) {
  const {
    lastProviderThreadByNativeThread,
    appliedSessionTitles,
    pendingBackgroundTasksByNativeThread,
    wakeEligibleBackgroundTasksByNativeThread,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    awaitedBackgroundTasksByNativeThread,
    userActionBackgroundTasksByNativeThread,
    session,
    goalsByNativeThread,
    goalCheckedTurns,
    lastKnownOpaqueTasks,
  } = ctx.state;

  const waitMarks = [awaitedBackgroundTasksByNativeThread, userActionBackgroundTasksByNativeThread];

  const rememberProviderThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (providerThread: OrchestrationV2ProviderThread) {
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId === undefined || nativeThreadId === null) {
        return;
      }
      const enriched = ctx.ops.withAdapterNativeMetadata(providerThread, nativeThreadId);
      yield* Ref.update(lastProviderThreadByNativeThread, (current) =>
        new Map(current).set(nativeThreadId, enriched),
      );
    });

  // `claude --resume` shows the native title. A failed or timed-out rename forgets the
  // applied title so the next turn, even after a restart, sends it again.
  const applySessionTitle = Effect.fn("ClaudeAdapterV2.applySessionTitle")(function* (
    query: ClaudeAgentSdkQuerySession,
    nativeThreadId: string,
    title: string,
  ) {
    if (appliedSessionTitles.get(nativeThreadId) === title) return;
    const renamed = yield* query
      .renameSession(title)
      .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
    if (renamed) {
      appliedSessionTitles.set(nativeThreadId, title);
    } else {
      appliedSessionTitles.delete(nativeThreadId);
    }
    const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (remembered !== undefined) {
      yield* rememberProviderThread(remembered);
    }
  });

  const rosterForNativeThread = (
    all: ReadonlyMap<string, Map<string, OrchestrationV2PendingBackgroundTask>>,
    nativeThreadId: string,
  ): Map<string, OrchestrationV2PendingBackgroundTask> =>
    all.get(nativeThreadId) ?? new Map<string, OrchestrationV2PendingBackgroundTask>();

  const hasPendingBackgroundTaskOnNativeThread = (nativeThreadId: string, taskId: string) =>
    Ref.get(pendingBackgroundTasksByNativeThread).pipe(
      Effect.map((all) => rosterForNativeThread(all, nativeThreadId).has(taskId)),
    );

  const taskIdSetForNativeThread = (
    all: ReadonlyMap<string, Set<string>>,
    nativeThreadId: string,
  ): Set<string> => all.get(nativeThreadId) ?? new Set<string>();

  const addTaskIdsToNativeThreadSet = (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
    taskIds: ReadonlyArray<string>,
  ) =>
    Ref.update(ref, (current) => {
      if (taskIds.length === 0) {
        return current;
      }
      const next = new Set(taskIdSetForNativeThread(current, nativeThreadId));
      let changed = false;
      for (const taskId of taskIds) {
        if (!next.has(taskId)) {
          next.add(taskId);
          changed = true;
        }
      }
      return changed ? new Map(current).set(nativeThreadId, next) : current;
    });

  const clearTaskIdFromNativeThreadSet = (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
    taskId: string,
  ) =>
    Ref.update(ref, (current) => {
      const existing = taskIdSetForNativeThread(current, nativeThreadId);
      if (!existing.has(taskId)) {
        return current;
      }
      const next = new Set(existing);
      next.delete(taskId);
      const updated = new Map(current);
      if (next.size === 0) {
        updated.delete(nativeThreadId);
      } else {
        updated.set(nativeThreadId, next);
      }
      return updated;
    });

  const clearNativeThreadTaskIdSet = (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
  ) =>
    Ref.update(ref, (current) => {
      if (!current.has(nativeThreadId)) {
        return current;
      }
      const updated = new Map(current);
      updated.delete(nativeThreadId);
      return updated;
    });

  const isWakeEligibleOpaqueBackgroundTaskOnNativeThread = (
    nativeThreadId: string,
    taskId: string,
  ) =>
    Ref.get(wakeEligibleBackgroundTasksByNativeThread).pipe(
      Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
    );

  const hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread = (
    nativeThreadId: string,
    taskId: string,
  ) =>
    Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread).pipe(
      Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
    );

  const isKnownOpaqueBackgroundTaskOnNativeThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
      if (yield* hasPendingBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
        return true;
      }
      if (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
        return true;
      }
      return yield* hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread(nativeThreadId, taskId);
    });

  const markWakeEligibleOpaqueBackgroundTasks = (
    nativeThreadId: string,
    taskIds: ReadonlyArray<string>,
  ) =>
    addTaskIdsToNativeThreadSet(wakeEligibleBackgroundTasksByNativeThread, nativeThreadId, taskIds);

  const consumeWakeEligibilityForBufferedNotification =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
      yield* clearTaskIdFromNativeThreadSet(
        wakeEligibleBackgroundTasksByNativeThread,
        nativeThreadId,
        taskId,
      );
      yield* addTaskIdsToNativeThreadSet(
        opaqueBackgroundTaskReplayTombstonesByNativeThread,
        nativeThreadId,
        [taskId],
      );
    });

  const clearOpaqueBackgroundTaskReplayTombstone = (nativeThreadId: string, taskId: string) =>
    clearTaskIdFromNativeThreadSet(
      opaqueBackgroundTaskReplayTombstonesByNativeThread,
      nativeThreadId,
      taskId,
    );

  // Untraced with roster emission: this runs for each streamed roster update.
  const owedWakeTasksForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
    const previous = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    const roster = rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      nativeThreadId,
    );
    const tasks: OrchestrationV2PendingBackgroundTask[] = [];
    for (const task of previous?.pendingBackgroundTasks ?? []) {
      if (
        !roster.has(task.taskId) &&
        (yield* isKnownOpaqueBackgroundTaskOnNativeThread(nativeThreadId, task.taskId))
      ) {
        // A notification is still owed, but the task has left the live roster.
        const { needsUserAction: _, needsUserActionAt: _at, ...completed } = task;
        tasks.push(completed);
      }
    }
    return tasks;
  });

  const emitProviderThreadRoster = Effect.fnUntraced(function* (input: {
    readonly nativeThreadId: string;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly status?: OrchestrationV2ProviderThread["status"];
  }) {
    const roster = rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      input.nativeThreadId,
    );
    const owedWakeTasks = yield* owedWakeTasksForNativeThread(input.nativeThreadId);
    const now = yield* DateTime.now;
    const providerThread: OrchestrationV2ProviderThread = {
      ...input.providerThread,
      providerSessionId: session.id,
      ...(input.status === undefined ? {} : { status: input.status }),
      pendingBackgroundTasks: [
        ...(yield* ctx.ops.publishedPendingBackgroundTasks(input.nativeThreadId, roster)),
        ...owedWakeTasks,
      ],
      ...(goalsByNativeThread.has(input.nativeThreadId)
        ? { goal: goalsByNativeThread.get(input.nativeThreadId) ?? null }
        : {}),
      updatedAt: now,
    };
    yield* rememberProviderThread(providerThread);
    yield* ctx.ops.emitProviderEvent({
      type: "provider_thread.updated",
      driver: CLAUDE_PROVIDER,
      providerThread,
      pendingBackgroundWork: owedWakeTasks.length > 0,
    });
  });

  const trackClaudeGoal = Effect.fnUntraced(function* (input: {
    readonly nativeThreadId: string;
    readonly context: ActiveClaudeTurnContext;
    readonly message: SDKMessage;
  }) {
    const current = goalsByNativeThread.get(input.nativeThreadId) ?? null;
    if (
      current?.status === "active" &&
      input.message.type === "assistant" &&
      input.message.parent_tool_use_id === null &&
      input.message.message.model !== "<synthetic>"
    ) {
      goalCheckedTurns.add(input.context.providerTurnId);
    }
    const next = nextClaudeGoal(current, input.message);
    if (next === undefined || ProviderAdapter.providerGoalsEqual(current, next)) return;
    goalsByNativeThread.set(input.nativeThreadId, next);
    const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
      input.nativeThreadId,
    );
    if (providerThread === undefined) return;
    const updated = { ...providerThread, goal: next, updatedAt: yield* DateTime.now };
    yield* rememberProviderThread(updated);
    yield* ctx.ops.emitProviderEvent({
      type: "provider_thread.updated",
      driver: CLAUDE_PROVIDER,
      providerThread: updated,
    });
  });

  const rememberOpaqueTasks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
    tasks.length === 0
      ? Effect.void
      : Ref.update(lastKnownOpaqueTasks, (current) => {
          const updated = new Map(current);
          for (const task of tasks) updated.set(task.taskId, task);
          for (const oldest of updated.keys()) {
            if (updated.size <= 64) break;
            updated.delete(oldest);
          }
          return updated;
        });

  const replacePendingBackgroundTasks =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      nativeThreadId: string,
      tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
    ) {
      yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
        const updated = new Map(current);
        if (tasks.length === 0) {
          updated.delete(nativeThreadId);
        } else {
          updated.set(
            nativeThreadId,
            new Map(
              tasks.map((task) => {
                const previous = current.get(nativeThreadId)?.get(task.taskId);
                return [task.taskId, { ...previous, ...task }] as const;
              }),
            ),
          );
        }
        return updated;
      });
      yield* rememberOpaqueTasks(tasks);
      if (tasks.length > 0) {
        yield* markWakeEligibleOpaqueBackgroundTasks(
          nativeThreadId,
          tasks.map((task) => task.taskId),
        );
      }
      const listed = new Set(tasks.map((task) => task.taskId));
      for (const ref of waitMarks) {
        yield* Ref.update(ref, (current) => {
          const awaited = current.get(nativeThreadId);
          if (awaited === undefined) return current;
          const kept = new Set([...awaited].filter((taskId) => listed.has(taskId)));
          if (kept.size === awaited.size) return current;
          const updated = new Map(current);
          if (kept.size === 0) updated.delete(nativeThreadId);
          else updated.set(nativeThreadId, kept);
          return updated;
        });
      }
    });

  const upsertPendingBackgroundTask =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      nativeThreadId: string,
      task: OrchestrationV2PendingBackgroundTask,
    ) {
      const startedWait = yield* Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
        const roster = new Map(rosterForNativeThread(current, nativeThreadId));
        const previous = roster.get(task.taskId);
        const startedWait =
          task.kind === "monitor"
            ? previous?.kind !== "monitor"
            : task.kind === "command" &&
              previous?.command === undefined &&
              isClaudeSleepTimer(task.command);
        roster.set(task.taskId, task);
        return [startedWait, new Map(current).set(nativeThreadId, roster)] as const;
      });
      if (startedWait) {
        yield* addTaskIdsToNativeThreadSet(awaitedBackgroundTasksByNativeThread, nativeThreadId, [
          task.taskId,
        ]);
      }
      yield* rememberOpaqueTasks([task]);
      yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, [task.taskId]);
    });

  const clearPendingBackgroundTask = (nativeThreadId: string, taskId: string) =>
    Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
      const roster = rosterForNativeThread(current, nativeThreadId);
      if (!roster.has(taskId)) {
        return [false, current] as const;
      }
      const nextRoster = new Map(roster);
      nextRoster.delete(taskId);
      const updated = new Map(current);
      if (nextRoster.size === 0) {
        updated.delete(nativeThreadId);
      } else {
        updated.set(nativeThreadId, nextRoster);
      }
      return [true, updated] as const;
    }).pipe(
      Effect.tap(() =>
        Effect.forEach(
          waitMarks,
          (ref) => clearTaskIdFromNativeThreadSet(ref, nativeThreadId, taskId),
          { discard: true },
        ),
      ),
    );

  const clearPendingBackgroundTasksForNativeThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string) {
      yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
        if (!current.has(nativeThreadId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeThreadId);
        return updated;
      });
      for (const ref of waitMarks) yield* clearNativeThreadTaskIdSet(ref, nativeThreadId);
      yield* ctx.ops.endClaudeMonitorTasks(
        (_taskId, task) => task.nativeThreadId === nativeThreadId,
      );
    });

  return {
    rememberProviderThread,
    applySessionTitle,
    rosterForNativeThread,
    hasPendingBackgroundTaskOnNativeThread,
    taskIdSetForNativeThread,
    addTaskIdsToNativeThreadSet,
    clearTaskIdFromNativeThreadSet,
    clearNativeThreadTaskIdSet,
    isWakeEligibleOpaqueBackgroundTaskOnNativeThread,
    isKnownOpaqueBackgroundTaskOnNativeThread,
    consumeWakeEligibilityForBufferedNotification,
    clearOpaqueBackgroundTaskReplayTombstone,
    owedWakeTasksForNativeThread,
    emitProviderThreadRoster,
    trackClaudeGoal,
    replacePendingBackgroundTasks,
    upsertPendingBackgroundTask,
    clearPendingBackgroundTask,
    clearPendingBackgroundTasksForNativeThread,
  } satisfies Pick<
    ClaudeOps,
    | "rememberProviderThread"
    | "applySessionTitle"
    | "rosterForNativeThread"
    | "hasPendingBackgroundTaskOnNativeThread"
    | "taskIdSetForNativeThread"
    | "addTaskIdsToNativeThreadSet"
    | "clearTaskIdFromNativeThreadSet"
    | "clearNativeThreadTaskIdSet"
    | "isWakeEligibleOpaqueBackgroundTaskOnNativeThread"
    | "isKnownOpaqueBackgroundTaskOnNativeThread"
    | "consumeWakeEligibilityForBufferedNotification"
    | "clearOpaqueBackgroundTaskReplayTombstone"
    | "owedWakeTasksForNativeThread"
    | "emitProviderThreadRoster"
    | "trackClaudeGoal"
    | "replacePendingBackgroundTasks"
    | "upsertPendingBackgroundTask"
    | "clearPendingBackgroundTask"
    | "clearPendingBackgroundTasksForNativeThread"
  >;
}

export function makeClaudeRosterReset(ctx: ClaudeSessionContext) {
  const {
    pendingBackgroundTasksByNativeThread,
    lastProviderThreadByNativeThread,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    wakeBuffers,
    requestedContinuations,
    awaitedBackgroundTasksByNativeThread,
    scheduledWakeupsByNativeThread,
    possibleEarlyWakeNativeThreads,
    wakeEligibleBackgroundTasksByNativeThread,
    activeTurn,
  } = ctx.state;

  /** Work the process ran whose outcome never reached the agent. Read it before the roster clears. */
  const unreportedBackgroundTasks = Effect.fnUntraced(function* (nativeThreadId: string) {
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
    const notified = new Set(
      buffered.flatMap((message) =>
        message.type === "system" && message.subtype === "task_notification"
          ? [message.task_id]
          : [],
      ),
    );
    // Idle outcomes reach Claude only through a wake; a requested one still delivers its buffer.
    const wakeRequested = (yield* Ref.get(requestedContinuations)).has(nativeThreadId);
    return [
      ...claudePendingBackgroundTasksFromRoster(
        ctx.ops.rosterForNativeThread(
          yield* Ref.get(pendingBackgroundTasksByNativeThread),
          nativeThreadId,
        ),
        ctx.ops.taskIdSetForNativeThread(
          yield* Ref.get(awaitedBackgroundTasksByNativeThread),
          nativeThreadId,
        ),
      ),
      ...(yield* ctx.ops.owedWakeTasksForNativeThread(nativeThreadId)),
    ].filter((task) => !(wakeRequested && notified.has(task.taskId)));
  });

  const emitLostBackgroundWork = Effect.fnUntraced(function* (
    nativeThreadId: string,
    tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  ) {
    const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (tasks.length === 0 || providerThread === undefined || providerThread.appThreadId === null) {
      return;
    }
    yield* ctx.ops.emitProviderEvent({
      type: "background_work.lost",
      driver: CLAUDE_PROVIDER,
      threadId: providerThread.appThreadId,
      providerThreadId: providerThread.id,
      tasks: [...tasks],
    });
  });

  // The SDK emits no initial roster; reset roster and wake eligibility when opening a live query.
  const resetBackgroundTaskStateForNativeThreadProcess = Effect.fnUntraced(function* (
    nativeThreadId: string,
    options?: {
      readonly status?: OrchestrationV2ProviderThread["status"];
      /** The process exited on its own, taking work whose outcome had not reached the agent. */
      readonly exitedUnexpectedly?: boolean;
    },
  ) {
    const roster = ctx.ops.rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      nativeThreadId,
    );
    const hadRoster = roster.size > 0;
    const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    const hadPersistedRoster = (remembered?.pendingBackgroundTasks?.length ?? 0) > 0;
    const priorOpaqueTombstones = ctx.ops.taskIdSetForNativeThread(
      yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
      nativeThreadId,
    );
    const bufferedTaskNotificationIds = new Set<string>();
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
    if (buffered !== undefined) {
      for (const message of buffered.messages) {
        if (message.type === "system" && message.subtype === "task_notification") {
          bufferedTaskNotificationIds.add(message.task_id);
        }
      }
    }
    const preservedOpaqueTombstones = [...priorOpaqueTombstones].filter((taskId) =>
      bufferedTaskNotificationIds.has(taskId),
    );
    const lostBackgroundTasks =
      options?.exitedUnexpectedly === true ? yield* unreportedBackgroundTasks(nativeThreadId) : [];
    scheduledWakeupsByNativeThread.delete(nativeThreadId);
    possibleEarlyWakeNativeThreads.delete(nativeThreadId);
    yield* ctx.ops.clearPendingBackgroundTasksForNativeThread(nativeThreadId);
    yield* ctx.ops.clearNativeThreadTaskIdSet(
      wakeEligibleBackgroundTasksByNativeThread,
      nativeThreadId,
    );
    yield* ctx.ops.clearNativeThreadTaskIdSet(
      opaqueBackgroundTaskReplayTombstonesByNativeThread,
      nativeThreadId,
    );
    if (preservedOpaqueTombstones.length > 0) {
      yield* ctx.ops.addTaskIdsToNativeThreadSet(
        opaqueBackgroundTaskReplayTombstonesByNativeThread,
        nativeThreadId,
        preservedOpaqueTombstones,
      );
    }
    if (remembered === undefined) {
      return;
    }
    yield* emitLostBackgroundWork(nativeThreadId, lostBackgroundTasks);
    if (!hadRoster && !hadPersistedRoster) {
      return;
    }
    const activeContext = yield* Ref.get(activeTurn);
    const status =
      options?.status ??
      (activeContext === null
        ? ("idle" as const)
        : remembered.status === "idle"
          ? ("active" as const)
          : remembered.status);
    yield* ctx.ops.emitProviderThreadRoster({
      nativeThreadId,
      providerThread: remembered,
      status,
    });
  });

  return {
    unreportedBackgroundTasks,
    emitLostBackgroundWork,
    resetBackgroundTaskStateForNativeThreadProcess,
  } satisfies Pick<
    ClaudeOps,
    | "unreportedBackgroundTasks"
    | "emitLostBackgroundWork"
    | "resetBackgroundTaskStateForNativeThreadProcess"
  >;
}

export function makeClaudeRosterFrames(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;
  const {
    lastProviderThreadByNativeThread,
    subagentToolCalls,
    toolUseIdsByTaskId,
    pendingBackgroundTasksByNativeThread,
    awaitedBackgroundTasksByNativeThread,
    wakeEligibleBackgroundTasksByNativeThread,
  } = ctx.state;

  // Untraced like the roster message handling: it runs for every streamed roster change.
  const emitRosterUpdate = Effect.fnUntraced(function* (
    nativeThreadId: string,
    activeContext: ActiveClaudeTurnContext | null,
  ) {
    const baseThread =
      activeContext?.input.providerThread ??
      (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (baseThread === undefined) {
      return;
    }
    const status =
      activeContext === null
        ? ("idle" as const)
        : baseThread.status === "idle"
          ? ("active" as const)
          : baseThread.status;
    yield* ctx.ops.emitProviderThreadRoster({
      nativeThreadId,
      providerThread: baseThread,
      status,
    });
  });

  const backgroundTaskLaunch = (
    activeContext: ActiveClaudeTurnContext | null,
    toolUseId: string | undefined,
  ): Pick<OrchestrationV2PendingBackgroundTask, "command" | "itemId" | "sourceThreadId"> => {
    // A background subagent keeps launching shells after the root turn settles.
    const launch =
      toolUseId === undefined
        ? undefined
        : (activeContext?.toolCalls.get(toolUseId) ?? subagentToolCalls.get(toolUseId));
    const command =
      launch?.classification.itemType === "command_execution" || launch?.toolName === "Monitor"
        ? firstStringInputField(launch.input, ["command"])
        : undefined;
    if (launch === undefined || command === undefined) return {};
    return {
      command,
      itemId: idAllocator.derive.turnItemFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: launch.nativeItemId,
      }),
      sourceThreadId: launch.threadId,
    };
  };

  // The agent was waiting on a command a steer moved, so its thread keeps waiting. The roster entry
  // and its tool call can become known in either order. Each mark is used once, so a later roster
  // cannot undo the agent's own choice to stop waiting.
  const awaitCommandsMovedForSteer = Effect.fnUntraced(function* (
    nativeThreadId: string,
    activeContext: ActiveClaudeTurnContext | null,
  ) {
    const movedForSteer = activeContext?.movedForSteer;
    if (movedForSteer === undefined || movedForSteer.size === 0) return false;
    const roster = ctx.ops.rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      nativeThreadId,
    );
    const taskIds = [...roster.values()].flatMap((task) =>
      task.nativeItemId !== undefined && movedForSteer.delete(task.nativeItemId)
        ? [task.taskId]
        : [],
    );
    yield* ctx.ops.addTaskIdsToNativeThreadSet(
      awaitedBackgroundTasksByNativeThread,
      nativeThreadId,
      taskIds,
    );
    return taskIds.length > 0;
  });

  const applyBackgroundTaskRosterMessage = Effect.fnUntraced(function* (input: {
    readonly nativeThreadId: string;
    readonly message: SDKMessage;
    readonly activeContext: ActiveClaudeTurnContext | null;
  }) {
    const message = input.message;
    let rosterChanged = false;

    if (isClaudeBackgroundTasksChangedMessage(message)) {
      const roster = Reflect.get(message, "tasks");
      if (!Array.isArray(roster)) {
        return false;
      }
      const nextTasks: OrchestrationV2PendingBackgroundTask[] = [];
      const listedTaskIds = new Set(
        roster.flatMap((entry) => {
          const taskId =
            entry !== null && typeof entry === "object" ? Reflect.get(entry, "task_id") : undefined;
          return typeof taskId === "string" ? [taskId] : [];
        }),
      );
      const monitorTasks = yield* ctx.ops.endClaudeMonitorTasks(
        (taskId, task) =>
          task.nativeThreadId === input.nativeThreadId && !listedTaskIds.has(taskId),
      );
      const toolUseIds = new Map(yield* Ref.get(toolUseIdsByTaskId));
      // A live task keeps its tool call after the bounded map evicts it.
      const current = ctx.ops.rosterForNativeThread(
        yield* Ref.get(pendingBackgroundTasksByNativeThread),
        input.nativeThreadId,
      );
      for (const [taskId, task] of current) {
        if (task.nativeItemId !== undefined && !toolUseIds.has(taskId)) {
          toolUseIds.set(taskId, task.nativeItemId);
        }
      }
      for (const entry of roster) {
        const task = parseClaudeBackgroundTaskEntry(entry, monitorTasks, toolUseIds);
        if (task !== null) {
          // A foreground command Claude moved to the background first appears here.
          nextTasks.push({
            ...backgroundTaskLaunch(input.activeContext, task.nativeItemId),
            ...task,
          });
        }
      }
      yield* ctx.ops.replacePendingBackgroundTasks(input.nativeThreadId, nextTasks);
      yield* awaitCommandsMovedForSteer(input.nativeThreadId, input.activeContext);
      rosterChanged = true;
    } else if (message.type === "system" && message.subtype === "task_started") {
      if (!isClaudeNonSubagentTask(message)) {
        return false;
      }
      const toolUseId = message.tool_use_id?.trim() || undefined;
      if (toolUseId !== undefined) {
        // A foreground command can move to the background later, so remember every one.
        yield* Ref.update(toolUseIdsByTaskId, (current) => {
          const updated = new Map(current).set(message.task_id, toolUseId);
          for (const oldest of updated.keys()) {
            if (updated.size <= 64) break;
            updated.delete(oldest);
          }
          return updated;
        });
      }
      // A roster can list a moved command before this frame names its tool call.
      if (
        message.is_backgrounded === false &&
        !(yield* ctx.ops.hasPendingBackgroundTaskOnNativeThread(
          input.nativeThreadId,
          message.task_id,
        ))
      ) {
        return false;
      }
      yield* ctx.ops.upsertPendingBackgroundTask(input.nativeThreadId, {
        ...backgroundTaskLaunch(input.activeContext, message.tool_use_id),
        ...claudePendingBackgroundTask({
          taskId: message.task_id,
          taskType: claudeTaskTypeFromSdkMessage(message),
          startedByMonitor: yield* ctx.ops.isClaudeMonitorTask({
            nativeThreadId: input.nativeThreadId,
            taskId: message.task_id,
            toolUseId: message.tool_use_id,
          }),
          description: typeof message.description === "string" ? message.description : undefined,
          parentTaskId: Reflect.get(message, "parent_task_id"),
          toolUseId,
        }),
      });
      yield* awaitCommandsMovedForSteer(input.nativeThreadId, input.activeContext);
      rosterChanged = true;
    } else if (message.type === "system" && message.subtype === "task_notification") {
      yield* ctx.ops.endClaudeMonitorTasks((taskId) => taskId === message.task_id);
      yield* Ref.update(toolUseIdsByTaskId, (current) => {
        if (!current.has(message.task_id)) return current;
        const updated = new Map(current);
        updated.delete(message.task_id);
        return updated;
      });
      const removed = yield* ctx.ops.clearPendingBackgroundTask(
        input.nativeThreadId,
        message.task_id,
      );
      yield* ctx.ops.clearTaskIdFromNativeThreadSet(
        wakeEligibleBackgroundTasksByNativeThread,
        input.nativeThreadId,
        message.task_id,
      );
      rosterChanged = removed;
    }

    if (!rosterChanged) {
      return false;
    }

    yield* emitRosterUpdate(input.nativeThreadId, input.activeContext);
    return true;
  });

  return {
    emitRosterUpdate,
    awaitCommandsMovedForSteer,
    applyBackgroundTaskRosterMessage,
  } satisfies Pick<
    ClaudeOps,
    "emitRosterUpdate" | "awaitCommandsMovedForSteer" | "applyBackgroundTaskRosterMessage"
  >;
}
