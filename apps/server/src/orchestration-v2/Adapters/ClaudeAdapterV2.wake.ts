import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Ref from "effect/Ref";
import * as Effect from "effect/Effect";
import type { BackgroundWorkReport } from "@hobotnica/provider-core/server/notification";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultBlocksFromAssistantMessage,
  claudeToolResultBlocksFromUserMessage,
} from "./claudeToolProjection.ts";
import {
  isClaudeTurnStartMessage,
  CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS,
  claudePendingBackgroundTasksFromRoster,
  CLAUDE_SCHEDULED_WAKEUP_TASK,
  isClaudeRootTurnFrame,
  isClaudeNonSubagentTask,
} from "./ClaudeAdapterV2.background.ts";
import * as DateTime from "effect/DateTime";
import {
  isClaudeTaskNotificationOriginResult,
  isClaudeEmptyTaskNotificationSuccess,
  claudeWakeBufferDetail,
} from "./ClaudeAdapterV2.turn.ts";
import type { OrchestrationV2PendingBackgroundTask } from "@hobotnica/contracts";
import {
  claudeSettledSubagentToolUseIds,
  parentToolUseIdFromSdkMessage,
} from "./ClaudeAdapterV2.tools.ts";
import { backgroundWorkNotification } from "@hobotnica/provider-core/server/notification";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";

export function makeClaudeWakeReports(ctx: ClaudeSessionContext) {
  const { nestedSubagentTaskIds, wakeReportsByNativeThread, claudeMonitors } = ctx.state;

  const isNestedSubagentTask = (taskId: string) =>
    Ref.get(nestedSubagentTaskIds).pipe(Effect.map((ids) => ids.has(taskId)));

  const recordWakeReport = (nativeThreadId: string, taskId: string, report: BackgroundWorkReport) =>
    Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => ({
      userTurns,
      reports: new Map(reports).set(
        nativeThreadId,
        new Map(reports.get(nativeThreadId)).set(taskId, {
          report,
          turn: userTurns.get(nativeThreadId) ?? 0,
        }),
      ),
    }));

  const startUserTurnForWakeReports = (nativeThreadId: string) =>
    Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
      const turn = (userTurns.get(nativeThreadId) ?? 0) + 1;
      const updatedTurns = new Map(userTurns).set(nativeThreadId, turn);
      const threadReports = reports.get(nativeThreadId);
      if (threadReports === undefined) return { userTurns: updatedTurns, reports };
      const kept = new Map([...threadReports].filter(([, entry]) => entry.turn >= turn - 1));
      const updatedReports = new Map(reports);
      if (kept.size === 0) updatedReports.delete(nativeThreadId);
      else updatedReports.set(nativeThreadId, kept);
      return { userTurns: updatedTurns, reports: updatedReports };
    });

  const takeWakeReports = (nativeThreadId: string) =>
    Ref.modify(wakeReportsByNativeThread, (current) => {
      const taken = current.reports.get(nativeThreadId);
      if (taken === undefined) return [taken, current] as const;
      const reports = new Map(current.reports);
      reports.delete(nativeThreadId);
      return [taken, { userTurns: current.userTurns, reports }] as const;
    });

  const clearWakeReports = (nativeThreadId: string) =>
    takeWakeReports(nativeThreadId).pipe(Effect.asVoid);

  const trackClaudeMonitorCalls = (message: SDKMessage) => {
    const started = claudeToolUseBlocksFromAssistantMessage(message).flatMap((toolUse) =>
      toolUse.name === "Monitor" ? [toolUse.id] : [],
    );
    const returned = [
      ...claudeToolResultBlocksFromAssistantMessage(message),
      ...claudeToolResultBlocksFromUserMessage(message),
    ].map((toolResult) => toolResult.tool_use_id);
    if (started.length === 0 && returned.length === 0) return Effect.void;
    return Ref.update(claudeMonitors, (current) => {
      const linked = new Set([...current.tasks.values()].map((task) => task.toolUseId));
      const opened = started.filter((id) => !linked.has(id) && !current.calls.has(id));
      const closed = returned.filter((id) => current.calls.has(id));
      if (opened.length === 0 && closed.length === 0) return current;
      const calls = new Set([...current.calls, ...opened]);
      for (const id of closed) calls.delete(id);
      return { ...current, calls };
    });
  };

  return {
    isNestedSubagentTask,
    recordWakeReport,
    startUserTurnForWakeReports,
    takeWakeReports,
    clearWakeReports,
    trackClaudeMonitorCalls,
  } satisfies Pick<
    ClaudeOps,
    | "isNestedSubagentTask"
    | "recordWakeReport"
    | "startUserTurnForWakeReports"
    | "takeWakeReports"
    | "clearWakeReports"
    | "trackClaudeMonitorCalls"
  >;
}

export function makeClaudeWakeSignals(ctx: ClaudeSessionContext) {
  const {
    scheduledWakeupsByNativeThread,
    possibleScheduledWakeStarts,
    activeTurn,
    possibleEarlyWakeNativeThreads,
    scheduleWakeupCalls,
    claudeMonitors,
    monitorEventWakeStarts,
    pendingBackgroundTasksByNativeThread,
    lastKnownOpaqueTasks,
  } = ctx.state;

  const trackClaudeScheduledWakeup = Effect.fnUntraced(function* (
    nativeThreadId: string,
    message: SDKMessage,
  ) {
    if (isClaudeTurnStartMessage(message)) {
      const scheduledFor = scheduledWakeupsByNativeThread.get(nativeThreadId);
      if (scheduledFor === undefined) return;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS) {
        possibleScheduledWakeStarts.add(message);
      }
      if (now >= scheduledFor) {
        scheduledWakeupsByNativeThread.delete(nativeThreadId);
      } else if (
        (yield* Ref.get(activeTurn)) === null &&
        now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS
      ) {
        possibleEarlyWakeNativeThreads.add(nativeThreadId);
      }
      return;
    }
    // A task notification also starts a turn by itself, so an early turn is the wake only
    // when its result is not a task notification's.
    if (message.type === "result") {
      if (
        possibleEarlyWakeNativeThreads.delete(nativeThreadId) &&
        !isClaudeTaskNotificationOriginResult(message)
      ) {
        scheduledWakeupsByNativeThread.delete(nativeThreadId);
      }
      return;
    }
    for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
      if (toolUse.name === "ScheduleWakeup") scheduleWakeupCalls.add(toolUse.id);
    }
    if (message.type !== "user") return;
    const returned = claudeToolResultBlocksFromUserMessage(message).filter((toolResult) =>
      scheduleWakeupCalls.delete(toolResult.tool_use_id),
    );
    if (returned.length === 0) return;
    const result = message.tool_use_result;
    const scheduledFor =
      returned.length === 1 && typeof result === "object" && result !== null
        ? Reflect.get(result, "scheduledFor")
        : undefined;
    // stop:true reports scheduledFor 0. A failed call also clears: losing the hold early
    // is recoverable, a hold that outlives its wakeup is not.
    possibleEarlyWakeNativeThreads.delete(nativeThreadId);
    if (typeof scheduledFor === "number" && scheduledFor > 0) {
      scheduledWakeupsByNativeThread.set(nativeThreadId, scheduledFor);
    } else {
      scheduledWakeupsByNativeThread.delete(nativeThreadId);
    }
  });

  const publishedPendingBackgroundTasks = Effect.fnUntraced(function* (
    nativeThreadId: string | null,
    roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
  ) {
    if (nativeThreadId === null) return [];
    const tasks = claudePendingBackgroundTasksFromRoster(
      roster,
      ctx.ops.taskIdSetForNativeThread(
        yield* Ref.get(ctx.state.awaitedBackgroundTasksByNativeThread),
        nativeThreadId,
      ),
      (yield* Ref.get(ctx.state.userActionBackgroundTasksByNativeThread)).get(nativeThreadId),
    );
    return scheduledWakeupsByNativeThread.has(nativeThreadId)
      ? [...tasks, CLAUDE_SCHEDULED_WAKEUP_TASK]
      : tasks;
  });

  const isClaudeMonitorTask = (input: {
    readonly nativeThreadId: string;
    readonly taskId: string;
    readonly toolUseId: string | undefined;
  }) =>
    Ref.modify(claudeMonitors, (current) => {
      if (current.tasks.has(input.taskId)) return [true, current] as const;
      if (input.toolUseId === undefined || !current.calls.has(input.toolUseId)) {
        return [false, current] as const;
      }
      const calls = new Set(current.calls);
      calls.delete(input.toolUseId);
      const tasks = new Map(current.tasks).set(input.taskId, {
        toolUseId: input.toolUseId,
        nativeThreadId: input.nativeThreadId,
      });
      return [true, { calls, tasks }] as const;
    });

  const endClaudeMonitorTasks = (
    ended: (taskId: string, task: { readonly nativeThreadId: string }) => boolean,
  ) =>
    Ref.modify(claudeMonitors, (current) => {
      const endedIds = [...current.tasks].filter(([taskId, task]) => ended(taskId, task));
      if (endedIds.length === 0) return [current.tasks, current] as const;
      const tasks = new Map(current.tasks);
      for (const [taskId] of endedIds) tasks.delete(taskId);
      return [tasks, { ...current, tasks }] as const;
    });

  const hasRunningClaudeMonitor = (nativeThreadId: string) =>
    Ref.get(claudeMonitors).pipe(
      Effect.map((current) =>
        [...current.tasks.values()].some((task) => task.nativeThreadId === nativeThreadId),
      ),
    );

  // The buffer's first wake is a Monitor event: its result, once known, is a task notification's.
  const isClaudeMonitorEventWake = (messages: ReadonlyArray<SDKMessage>) => {
    const startIndex = messages.findIndex(isClaudeTurnStartMessage);
    const start = messages[startIndex];
    if (start === undefined || !monitorEventWakeStarts.has(start)) return false;
    const result = messages
      .slice(startIndex + 1)
      .find((entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry));
    return result === undefined || isClaudeTaskNotificationOriginResult(result);
  };

  const claudeTaskOutcome = (status: "completed" | "failed" | "stopped") =>
    status === "completed" ? "completed" : status === "stopped" ? "cancelled" : "failed";

  // Reads the roster, so call it before the notification clears the task from it.
  const opaqueTaskWakeReport = Effect.fnUntraced(function* (
    nativeThreadId: string,
    message: Extract<SDKMessage, { readonly subtype: "task_notification" }>,
  ): Effect.fn.Return<BackgroundWorkReport> {
    const task =
      ctx.ops
        .rosterForNativeThread(yield* Ref.get(pendingBackgroundTasksByNativeThread), nativeThreadId)
        .get(message.task_id) ?? (yield* Ref.get(lastKnownOpaqueTasks)).get(message.task_id);
    yield* Ref.update(lastKnownOpaqueTasks, (current) => {
      if (!current.has(message.task_id)) return current;
      const updated = new Map(current);
      updated.delete(message.task_id);
      return updated;
    });
    const outcome = claudeTaskOutcome(message.status);
    const label = task?.description;
    switch (task?.kind) {
      case "subagent":
        return { kind: "subagent", label, outcome, childThreadId: task.childThreadId };
      case "monitor":
      case "background_task":
        return { kind: task.kind, label, outcome };
      case "command":
      case undefined:
        return { kind: "command", label, outcome };
    }
  });

  return {
    trackClaudeScheduledWakeup,
    publishedPendingBackgroundTasks,
    isClaudeMonitorTask,
    endClaudeMonitorTasks,
    hasRunningClaudeMonitor,
    isClaudeMonitorEventWake,
    claudeTaskOutcome,
    opaqueTaskWakeReport,
  } satisfies Pick<
    ClaudeOps,
    | "trackClaudeScheduledWakeup"
    | "publishedPendingBackgroundTasks"
    | "isClaudeMonitorTask"
    | "endClaudeMonitorTasks"
    | "hasRunningClaudeMonitor"
    | "isClaudeMonitorEventWake"
    | "claudeTaskOutcome"
    | "opaqueTaskWakeReport"
  >;
}

export function makeClaudeWakeState(ctx: ClaudeSessionContext) {
  const { absorbedWakes, wakeBuffers, requestedContinuations } = ctx.state;

  const forgetAbsorbedWake = (nativeThreadId: string) =>
    Ref.update(absorbedWakes, (current) => {
      if (!current.has(nativeThreadId)) return current;
      const updated = new Set(current);
      updated.delete(nativeThreadId);
      return updated;
    });

  const clearWakeStateForNativeThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string) {
      yield* ctx.ops.clearWakeReports(nativeThreadId);
      yield* Ref.update(wakeBuffers, (current) => {
        if (!current.has(nativeThreadId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeThreadId);
        return updated;
      });
      yield* Ref.update(requestedContinuations, (current) => {
        if (!current.has(nativeThreadId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeThreadId);
        return updated;
      });
      yield* forgetAbsorbedWake(nativeThreadId);
    });

  const releaseContinuationLatch = (nativeThreadId: string) =>
    Ref.update(requestedContinuations, (current) => {
      if (!current.has(nativeThreadId)) return current;
      const updated = new Map(current);
      updated.delete(nativeThreadId);
      return updated;
    });

  // Claude runs one root turn at a time, so a user turn's result also ends a wake turn it
  // folded in. The continuation replays that wake's buffered frames but gets no result of its own.
  const markAbsorbedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
    const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
    if (latch !== undefined && latch.retired !== null) {
      yield* releaseContinuationLatch(nativeThreadId);
      return;
    }
    const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
    const lastResult = messages.findLastIndex((entry) => entry.type === "result");
    if (!messages.slice(lastResult + 1).some(isClaudeRootTurnFrame)) return;
    yield* Ref.update(absorbedWakes, (current) => new Set(current).add(nativeThreadId));
    if (latch !== undefined && latch.end === undefined) {
      yield* Ref.update(requestedContinuations, (current) =>
        new Map(current).set(nativeThreadId, {
          ...latch,
          end: messages.findLast(isClaudeRootTurnFrame),
        }),
      );
    }
  });

  return {
    forgetAbsorbedWake,
    clearWakeStateForNativeThread,
    releaseContinuationLatch,
    markAbsorbedWake,
  } satisfies Pick<
    ClaudeOps,
    | "forgetAbsorbedWake"
    | "clearWakeStateForNativeThread"
    | "releaseContinuationLatch"
    | "markAbsorbedWake"
  >;
}

export function makeClaudeWakeBuffer(ctx: ClaudeSessionContext) {
  const { continuationRequests } = ctx.adapter;
  const {
    wakeBuffers,
    sessionSubagentsByTaskId,
    requestedContinuations,
    bufferedResultArrivals,
    possibleScheduledWakeStarts,
    monitorEventWakeStarts,
    lastTurnRouteByNativeThread,
    wakeReportsByNativeThread,
    sdkMessageLock,
    wakeEligibleBackgroundTasksByNativeThread,
    lastProviderThreadByNativeThread,
  } = ctx.state;
  const { input } = ctx;

  const bufferWakeMessage = Effect.fnUntraced(function* (wakeInput: {
    readonly nativeThreadId: string;
    readonly message: SDKMessage;
  }) {
    const message = wakeInput.message;
    const isNotification = message.type === "system" && message.subtype === "task_notification";
    const isPendingTaskNotification =
      isNotification &&
      (yield* ctx.ops.isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
        wakeInput.nativeThreadId,
        message.task_id,
      ));
    const bufferedMessages =
      (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId)?.messages ?? [];
    const isNestedSubagentNotification =
      isNotification &&
      !isPendingTaskNotification &&
      (yield* ctx.ops.isNestedSubagentTask(message.task_id));
    const isPendingSubagentNotification =
      isNotification &&
      !isPendingTaskNotification &&
      !isNestedSubagentNotification &&
      ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.status === "running" ||
        bufferedMessages.some(
          (entry) =>
            entry.type === "system" &&
            entry.subtype === "task_started" &&
            entry.task_id === message.task_id,
        ));
    // Idle-wake task_started must reach the continuation drain before child frames can find their owner.
    const isNewSubagentTaskStarted =
      message.type === "system" &&
      message.subtype === "task_started" &&
      !isClaudeNonSubagentTask(message);
    const isKnownSubagentTaskStarted =
      message.type === "system" &&
      message.subtype === "task_started" &&
      (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
    // A completed subagent that Claude resumes on its own (under its launch
    // call, unlike SendMessage) has no live run left to show it while the
    // root is idle; only a continuation does.
    let isResumedSubagentTaskStarted = false;
    if (
      isKnownSubagentTaskStarted &&
      message.type === "system" &&
      message.subtype === "task_started"
    ) {
      const now = yield* DateTime.now;
      isResumedSubagentTaskStarted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
        const registered = current.get(message.task_id);
        if (registered === undefined || registered.task.status === "running") {
          return [false, current] as const;
        }
        const { progress: _staleProgress, ...priorTask } = registered.task;
        return [
          registered.runToolUseId === message.tool_use_id,
          new Map(current).set(message.task_id, {
            ...registered,
            confirmedOutcome: undefined,
            ...(message.run_id === undefined
              ? {}
              : { resultNativeItemId: `task:${message.task_id}:result:${message.run_id}` }),
            resultItemOrdinal: null,
            task: {
              ...priorTask,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          }),
        ] as const;
      });
    }
    const isWakeTurnStart = isClaudeTurnStartMessage(message);
    const isWakeEvidence =
      isPendingTaskNotification ||
      isPendingSubagentNotification ||
      isNestedSubagentNotification ||
      isKnownSubagentTaskStarted ||
      isNewSubagentTaskStarted ||
      isWakeTurnStart ||
      message.type === "assistant" ||
      message.type === "user" ||
      message.type === "result" ||
      message.type === "rate_limit_event";
    if (!isWakeEvidence) {
      return;
    }
    const retired = (yield* Ref.get(requestedContinuations)).get(wakeInput.nativeThreadId)?.retired;
    if (retired === "unopened" && (isPendingTaskNotification || isPendingSubagentNotification)) {
      yield* ctx.ops.releaseContinuationLatch(wakeInput.nativeThreadId);
    } else if (
      retired != null &&
      (isClaudeRootTurnFrame(message) ||
        message.type === "result" ||
        message.type === "rate_limit_event")
    ) {
      if (isClaudeEmptyTaskNotificationSuccess(message)) {
        yield* setRetiredLatch(wakeInput.nativeThreadId, "unopened");
      } else if (message.type === "result") {
        yield* ctx.ops.releaseContinuationLatch(wakeInput.nativeThreadId);
        yield* offerBufferedWake(wakeInput.nativeThreadId);
      } else if (isClaudeRootTurnFrame(message)) {
        yield* setRetiredLatch(wakeInput.nativeThreadId, "opened");
        yield* dropSettledSubagents(
          wakeInput.nativeThreadId,
          claudeSettledSubagentToolUseIds([message]),
        );
      }
      return;
    }
    const notificationSummary =
      isNotification && typeof message.summary === "string" && message.summary.length > 0
        ? message.summary
        : null;
    if (isPendingTaskNotification) {
      yield* ctx.ops.recordWakeReport(
        wakeInput.nativeThreadId,
        message.task_id,
        yield* ctx.ops.opaqueTaskWakeReport(wakeInput.nativeThreadId, message),
      );
    } else if (isPendingSubagentNotification) {
      const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
      const started = bufferedMessages.find(
        (entry) =>
          entry.type === "system" &&
          entry.subtype === "task_started" &&
          entry.task_id === message.task_id,
      );
      yield* ctx.ops.recordWakeReport(wakeInput.nativeThreadId, message.task_id, {
        kind: "subagent",
        label:
          registered?.task.title ??
          (started?.type === "system" && started.subtype === "task_started"
            ? started.description
            : undefined),
        outcome: ctx.ops.claudeTaskOutcome(message.status),
        childThreadId: registered?.childThreadId,
      });
    }
    if (message.type === "result") {
      bufferedResultArrivals.set(message, yield* DateTime.now);
    }
    if (isClaudeRootTurnFrame(message)) {
      yield* ctx.ops.forgetAbsorbedWake(wakeInput.nativeThreadId);
    }
    if (
      isWakeTurnStart &&
      !possibleScheduledWakeStarts.has(message) &&
      (yield* ctx.ops.hasRunningClaudeMonitor(wakeInput.nativeThreadId))
    ) {
      monitorEventWakeStarts.add(message);
    }
    yield* Ref.update(wakeBuffers, (current) => {
      const existing = current.get(wakeInput.nativeThreadId);
      const updated = new Map(current);
      // SDK dispatch and replay share one permit. Appends never race a drain.
      const messages = existing?.messages ?? [];
      messages.push(message);
      updated.set(wakeInput.nativeThreadId, {
        messages,
        detail: notificationSummary ?? existing?.detail ?? null,
      });
      return updated;
    });
    if (isPendingTaskNotification) {
      yield* ctx.ops.consumeWakeEligibilityForBufferedNotification(
        wakeInput.nativeThreadId,
        message.task_id,
      );
    }
    if (message.type === "result" && !isClaudeEmptyTaskNotificationSuccess(message)) {
      yield* Ref.update(requestedContinuations, (current) => {
        const latch = current.get(wakeInput.nativeThreadId);
        if (latch === undefined || latch.end !== undefined) return current;
        return new Map(current).set(wakeInput.nativeThreadId, { ...latch, end: message });
      });
    }
    if ((yield* Ref.get(requestedContinuations)).has(wakeInput.nativeThreadId)) return;
    // Open continuations only after root init, user, assistant, or result frames prove a wake began.
    // Background child frames can stream while the root is idle.
    const buffered = (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId);
    const hasBufferedNotification =
      buffered?.messages.some(
        (entry) => entry.type === "system" && entry.subtype === "task_notification",
      ) ?? false;
    const isNativeOpaqueWakeFrame =
      hasBufferedNotification &&
      (message.type === "assistant" || message.type === "user") &&
      parentToolUseIdFromSdkMessage(message) === null;
    if (
      !isPendingSubagentNotification &&
      !isResumedSubagentTaskStarted &&
      !isNativeOpaqueWakeFrame &&
      !isWakeTurnStart &&
      message.type !== "result"
    ) {
      return;
    }
    yield* offerWakeContinuation(wakeInput.nativeThreadId);
  });

  const offerWakeContinuation = Effect.fnUntraced(function* (nativeThreadId: string) {
    const route = (yield* Ref.get(lastTurnRouteByNativeThread)).get(nativeThreadId);
    if (route === undefined) {
      yield* Effect.logWarning("orchestration-v2.claude-wake-turn-unroutable", {
        providerSessionId: input.providerSessionId,
        nativeThreadId,
      });
      return;
    }
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
    const token = Symbol(nativeThreadId);
    // A recorded report names finished work, which outranks Monitor progress.
    const monitorEvent =
      ((yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId)?.size ?? 0) === 0 &&
      ctx.ops.isClaudeMonitorEventWake(buffered?.messages ?? []);
    const shouldOffer = yield* Ref.modify(requestedContinuations, (current) => {
      if (current.has(nativeThreadId)) {
        return [false, current] as const;
      }
      const updated = new Map(current);
      updated.set(nativeThreadId, {
        token,
        end: buffered?.messages.find(
          (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
        ),
        retired: null,
        monitorEvent,
      });
      return [true, updated] as const;
    });
    if (!shouldOffer) {
      return;
    }
    const reports = yield* ctx.ops.takeWakeReports(nativeThreadId);
    const notification = backgroundWorkNotification(
      monitorEvent
        ? [{ kind: "monitor", outcome: "updated" }]
        : [...(reports?.values() ?? [])].map((entry) => entry.report),
    );
    yield* Effect.logInfo("orchestration-v2.claude-wake-turn-detected", {
      providerSessionId: input.providerSessionId,
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
    });
    // A process reset can clear and re-latch this thread; a stale request must not retire the newer wake.
    const retire = (): Effect.Effect<void> =>
      sdkMessageLock.withPermits(1)(retireOfferedWake(nativeThreadId, token));
    yield* continuationRequests.offer({
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
      driver: CLAUDE_PROVIDER,
      detail: buffered?.detail ?? null,
      ...(notification === null ? {} : { notification }),
      clearIfCurrent: retire,
      onRunEndedWithoutStarting: retire,
    });
  });

  // Drops what the unstarted continuation would have shown. Starts of subagents still running stay
  // because later child frames and notifications resolve their owner from them.
  const retireOfferedWake = Effect.fnUntraced(function* (nativeThreadId: string, token: symbol) {
    const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
    if (latch?.token !== token) return;
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
    const messages = buffered ?? [];
    const endIndex = latch.end === undefined ? messages.length - 1 : messages.indexOf(latch.end);
    const retired = messages.slice(0, endIndex + 1);
    const later = messages.slice(endIndex + 1);
    const retiredTaskIds = new Set(
      retired.flatMap((entry) =>
        entry.type === "system" && entry.subtype === "task_notification" ? [entry.task_id] : [],
      ),
    );
    const settledToolUseIds = claudeSettledSubagentToolUseIds(retired);
    const kept = [
      ...retired.filter(
        (entry) =>
          entry.type === "system" &&
          entry.subtype === "task_started" &&
          !retiredTaskIds.has(entry.task_id) &&
          (entry.tool_use_id === undefined || !settledToolUseIds.has(entry.tool_use_id)),
      ),
      ...later,
    ];
    if (!(yield* replaceWakeBuffer(nativeThreadId, buffered, kept, retiredTaskIds))) return;
    for (const taskId of retiredTaskIds) {
      yield* ctx.ops.clearPendingBackgroundTask(nativeThreadId, taskId);
      yield* ctx.ops.clearTaskIdFromNativeThreadSet(
        wakeEligibleBackgroundTasksByNativeThread,
        nativeThreadId,
        taskId,
      );
      yield* ctx.ops.clearOpaqueBackgroundTaskReplayTombstone(nativeThreadId, taskId);
    }
    yield* ctx.ops.endClaudeMonitorTasks((taskId) => retiredTaskIds.has(taskId));
    const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (providerThread !== undefined)
      yield* ctx.ops.emitProviderThreadRoster({ nativeThreadId, providerThread });
    if (latch.end === undefined) {
      // A lifecycle result closes the root frames before it without opening the wake's turn.
      const sinceLifecycleResult = retired.slice(
        retired.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1,
      );
      yield* setRetiredLatch(
        nativeThreadId,
        sinceLifecycleResult.some(isClaudeRootTurnFrame) ? "opened" : "unopened",
      );
      return;
    }
    yield* ctx.ops.releaseContinuationLatch(nativeThreadId);
    yield* ctx.ops.forgetAbsorbedWake(nativeThreadId);
    yield* offerBufferedWake(nativeThreadId);
  });

  const setRetiredLatch = (nativeThreadId: string, retired: "unopened" | "opened") =>
    Ref.update(requestedContinuations, (current) => {
      const latch = current.get(nativeThreadId);
      return latch === undefined || latch.retired === retired
        ? current
        : new Map(current).set(nativeThreadId, { ...latch, retired });
    });

  // Compare-and-set: a process reset clears the buffer without the SDK message lock, and must not be undone.
  const replaceWakeBuffer = Effect.fnUntraced(function* (
    nativeThreadId: string,
    expected: ReadonlyArray<SDKMessage> | undefined,
    messages: Array<SDKMessage>,
    droppedTaskIds: ReadonlySet<string>,
  ) {
    const replaced = yield* Ref.modify(wakeBuffers, (current) => {
      if (current.get(nativeThreadId)?.messages !== expected) return [false, current] as const;
      const updated = new Map(current);
      if (messages.length === 0) updated.delete(nativeThreadId);
      else updated.set(nativeThreadId, { messages, detail: claudeWakeBufferDetail(messages) });
      return [true, updated] as const;
    });
    if (!replaced) return false;
    yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
      const threadReports = reports.get(nativeThreadId);
      if (threadReports === undefined) return { userTurns, reports };
      const remaining = new Map(
        [...threadReports].filter(([taskId]) => !droppedTaskIds.has(taskId)),
      );
      const updatedReports = new Map(reports);
      if (remaining.size === 0) updatedReports.delete(nativeThreadId);
      else updatedReports.set(nativeThreadId, remaining);
      return { userTurns, reports: updatedReports };
    });
    return true;
  });

  // A retired wake's dropped tool results still settle the subagents it kept for later frames.
  const dropSettledSubagents = Effect.fnUntraced(function* (
    nativeThreadId: string,
    settledToolUseIds: ReadonlySet<string>,
  ) {
    if (settledToolUseIds.size === 0) return;
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
    const messages = buffered ?? [];
    const settledTaskIds = new Set(
      messages.flatMap((entry) =>
        entry.type === "system" &&
        entry.subtype === "task_started" &&
        entry.tool_use_id !== undefined &&
        settledToolUseIds.has(entry.tool_use_id)
          ? [entry.task_id]
          : [],
      ),
    );
    const kept = messages.filter((entry) => {
      const parentToolUseId = parentToolUseIdFromSdkMessage(entry);
      return (
        (parentToolUseId === null || !settledToolUseIds.has(parentToolUseId)) &&
        !(entry.type === "system" && "task_id" in entry && settledTaskIds.has(entry.task_id))
      );
    });
    if (kept.length === messages.length) return;
    yield* replaceWakeBuffer(nativeThreadId, buffered, kept, settledTaskIds);
  });

  // After a retired wake releases its latch, a wake buffered behind it has had no offer of its own.
  const offerBufferedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
    const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
    if (yield* holdsBufferedWake(nativeThreadId, messages))
      yield* offerWakeContinuation(nativeThreadId);
  });

  const holdsBufferedWake = Effect.fnUntraced(function* (
    nativeThreadId: string,
    messages: ReadonlyArray<SDKMessage>,
  ) {
    const reports = (yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId);
    // A lifecycle result ends no turn, and closes the root frames before it.
    return (
      messages
        .slice(messages.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1)
        .some(isClaudeRootTurnFrame) ||
      messages.some(
        (entry) =>
          (entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry)) ||
          (entry.type === "system" &&
            entry.subtype === "task_notification" &&
            reports?.get(entry.task_id)?.report.kind === "subagent"),
      )
    );
  });

  return { bufferWakeMessage, offerBufferedWake, holdsBufferedWake } satisfies Pick<
    ClaudeOps,
    "bufferWakeMessage" | "offerBufferedWake" | "holdsBufferedWake"
  >;
}
