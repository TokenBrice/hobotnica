import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";
import { parseSessionUpdateEvent, type AcpToolCallState } from "./runtimeModel.ts";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@hobotnica/provider-core/server/notification";
import { toolStatus } from "./acpToolProjection.ts";
import { acpSubagentStatusBlocksTurnSettlement } from "./acpAdapterHelpers.ts";
import {
  acpPostSettleMonitorPromptShouldSuppress,
  acpPostSettleContinuationOfferEvidence,
  acpPostSettleWakeEvidence,
  acpPostSettleWakeShouldBuffer,
} from "./acpPostSettle.ts";
import type { AcpOps, AcpSessionContext, ActiveAcpSubagent, ActiveAcpTurn } from "./acpSession.ts";
import { acpSubagentHasPendingBackgroundWork } from "./acpSubagents.ts";

export function makeAcpBackgroundTrackingOps(ctx: AcpSessionContext) {
  const { flavor } = ctx.adapter;
  const {
    activeTurn,
    wakeReports,
    detachedBackgroundCommands,
    endedBackgroundTaskIds,
    runningBackgroundTaskIds,
  } = ctx.state;

  const recordWakeReport = Effect.fnUntraced(function* (key: string, report: BackgroundWorkReport) {
    const context = yield* Ref.get(activeTurn);
    if (context !== null && !context.promptSettled && !context.finalized) return;
    yield* Ref.update(wakeReports, ({ reports, offered }) => ({
      reports: new Map(reports).set(key, report),
      offered,
    }));
  });
  const endedDetachedBackgroundCommandLimit = 16;
  const detachedBackgroundCommandTurn = (taskId: string) =>
    Ref.get(detachedBackgroundCommands).pipe(Effect.map((turns) => turns.get(taskId)));
  /** The turn a background task's terminal belongs to: its detached turn, else the live one. */
  const backgroundCommandTurn = Effect.fnUntraced(function* (taskId: string) {
    const detached = yield* detachedBackgroundCommandTurn(taskId);
    if (detached !== undefined) return detached;
    const active = yield* Ref.get(activeTurn);
    return active?.finalized === false ? active : undefined;
  });
  const detachBackgroundCommands = (context: ActiveAcpTurn) =>
    Ref.update(detachedBackgroundCommands, (current) => {
      const next = new Map(current);
      for (const taskId of context.backgroundCommands.keys()) next.set(taskId, context);
      const ended = [...next].filter(([taskId, turn]) => {
        const toolCallId = turn.toolCallIdsByBackgroundTaskId.get(taskId);
        const tool = toolCallId === undefined ? undefined : turn.tools.get(toolCallId);
        const status = tool === undefined ? "completed" : toolStatus(tool.status);
        return status !== "pending" && status !== "running";
      });
      for (const [taskId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
        next.delete(taskId);
      }
      return next;
    });
  const endedBackgroundTaskIdLimit = 128;

  const setBackgroundTaskRunning =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (taskId: string, running: boolean) {
      if (running && (yield* Ref.get(endedBackgroundTaskIds)).has(taskId)) {
        return;
      }
      yield* Ref.update(runningBackgroundTaskIds, (current) => {
        if (current.has(taskId) === running) return current;
        const next = new Set(current);
        if (running) {
          next.add(taskId);
        } else {
          next.delete(taskId);
        }
        return next;
      });
    });

  const markBackgroundTaskEnded = (taskId: string) =>
    Ref.update(endedBackgroundTaskIds, (current) => {
      if (current.has(taskId)) return current;
      const next = new Set(current).add(taskId);
      for (const oldest of next) {
        if (next.size <= endedBackgroundTaskIdLimit) break;
        next.delete(oldest);
      }
      return next;
    }).pipe(Effect.andThen(setBackgroundTaskRunning(taskId, false)));

  const applyBackgroundTaskMutationRunning = (mutation: {
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
  }) =>
    mutation.status === "running"
      ? setBackgroundTaskRunning(mutation.taskId, true)
      : markBackgroundTaskEnded(mutation.taskId);

  const trackRunningBackgroundTools =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      notification: EffectAcpSchema.SessionNotification,
    ): Effect.fn.Return<void> {
      if (flavor.extractBackgroundTaskId === undefined) return;
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const taskId = flavor.extractBackgroundTaskId(toolCall);
        if (taskId === undefined) continue;
        const status = toolStatus(toolCall.status);
        yield* setBackgroundTaskRunning(taskId, status === "pending" || status === "running");
      }
    });
  return {
    recordWakeReport,
    detachedBackgroundCommandTurn,
    backgroundCommandTurn,
    detachBackgroundCommands,
    setBackgroundTaskRunning,
    applyBackgroundTaskMutationRunning,
    trackRunningBackgroundTools,
  } satisfies Pick<
    AcpOps,
    | "recordWakeReport"
    | "detachedBackgroundCommandTurn"
    | "backgroundCommandTurn"
    | "detachBackgroundCommands"
    | "setBackgroundTaskRunning"
    | "applyBackgroundTaskMutationRunning"
    | "trackRunningBackgroundTools"
  >;
}

export function makeAcpBackgroundSettlementOps(ctx: AcpSessionContext) {
  const { flavor } = ctx.adapter;
  const {
    activeTurn,
    agentRequests,
    carryoverSubagents,
    continuationRequested,
    midTurnUnreportedCompletedTaskIds,
    runningBackgroundTaskIds,
    sessionScope,
    wakeBuffer,
  } = ctx.state;

  const hasDeferredBackgroundWork = (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ): boolean => {
    if (flavor.wakeOnDetachedRequest && agentRequests.size > 0) return true;
    if (flavor.toolOutlivesPrompt !== undefined) {
      // A tool that never started has nothing to report later.
      for (const tool of context.tools.values()) {
        if (ignoreTool?.(tool) === true) continue;
        if (toolStatus(tool.status) === "running" && flavor.toolOutlivesPrompt(tool)) return true;
      }
    }
    if (context.awaitingBackgroundHydration.size > 0) return true;
    if (context.pendingInjectedReport.size > 0) return true;
    for (const [taskId, toolCallId] of context.toolCallIdsByBackgroundTaskId) {
      if (context.persistentBackgroundTaskIds.has(taskId)) continue;
      // Commands are as often a dev server as a wait; only their wake follows up.
      if (context.backgroundCommands.has(taskId)) continue;
      const tool = context.tools.get(toolCallId);
      if (tool === undefined) continue;
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running") return true;
    }
    // finalizeTurn idles these subagents, so waiting on them would never settle.
    if (
      flavor.subagentsIdleOnTurnCompletion === true &&
      flavor.subagentsOutlivingPrompt === undefined
    )
      return false;
    for (const subagent of context.subagents.values()) {
      if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
        return true;
      }
    }
    return false;
  };

  const reconcileSubagents = Effect.fn("AcpAdapterV2.reconcileSubagents")(function* (
    context: ActiveAcpTurn,
    mode: "wake" | "settlement" = "settlement",
  ) {
    if (flavor.subagentsOutlivingPrompt === undefined || context.interrupted || context.finalized)
      return;
    const nativeTaskId = (subagent: ActiveAcpSubagent) =>
      subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const launches = [...context.subagents.values()].filter(
      (subagent) =>
        subagent.task.status === "idle" ||
        (mode === "settlement" && acpSubagentStatusBlocksTurnSettlement(subagent.task.status)),
    );
    if (launches.length === 0) return;
    const atWork = yield* flavor.subagentsOutlivingPrompt({
      sessionId: context.nativeThreadId,
      nativeTaskIds: launches.map(nativeTaskId),
    });
    if (context.finalized || context.interrupted) return;
    for (const subagent of launches) {
      const id = nativeTaskId(subagent);
      const active = atWork.includes(id);
      if (active && subagent.task.status !== "idle") continue;
      if (
        !active &&
        (mode === "wake" || !acpSubagentStatusBlocksTurnSettlement(subagent.task.status))
      )
        continue;
      yield* ctx.ops.emitSubagent(
        context,
        {
          nativeTaskId: id,
          prompt: subagent.task.prompt,
          title: subagent.task.title,
          model: subagent.task.model,
          status: active ? "running" : "idle",
          childSessionId: subagent.childSessionId,
          result: null,
        },
        "activity",
      );
    }
  });

  const hasSurvivingBackgroundWork = (context: ActiveAcpTurn): boolean =>
    [...context.toolCallIdsByBackgroundTaskId.values()].some((toolCallId) => {
      const tool = context.tools.get(toolCallId);
      const status = tool === undefined ? undefined : toolStatus(tool.status);
      return status === "pending" || status === "running";
    }) ||
    [...context.subagents.values()].some((subagent) =>
      acpSubagentStatusBlocksTurnSettlement(subagent.task.status),
    );

  const rearmDeferredFinalize =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn) {
      if (!ctx.cell.defersFinalizeForBackgroundWork) return;
      if (!context.promptSettled || context.finalized) return;
      if (hasDeferredBackgroundWork(context)) return;
      yield* ctx.cell.scheduleDeferredFinalize(context);
    });

  const markAwaitingBackgroundHydration =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
      if (context.awaitingBackgroundHydration.has(taskId)) return;
      context.awaitingBackgroundHydration.add(taskId);
      yield* Effect.gen(function* () {
        yield* Effect.sleep("60000 millis");
        if (context.finalized || !context.awaitingBackgroundHydration.has(taskId)) return;
        context.awaitingBackgroundHydration.delete(taskId);
        const toolCallId = context.toolCallIdsByBackgroundTaskId.get(taskId);
        const tool = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
        if (tool !== undefined) {
          const status = toolStatus(tool.status);
          if (status === "pending" || status === "running") {
            yield* ctx.cell.emitTool(context, { ...tool, status: "completed" });
          }
        }
        yield* rearmDeferredFinalize(context);
      }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    });

  const markPendingInjectedReport =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
      if (!context.promptSettled) return;
      if (context.pendingInjectedReport.has(taskId)) return;
      context.pendingInjectedReport.add(taskId);
      yield* Effect.gen(function* () {
        yield* Effect.sleep("25000 millis");
        if (context.finalized || !context.pendingInjectedReport.has(taskId)) return;
        context.pendingInjectedReport.delete(taskId);
        yield* rearmDeferredFinalize(context);
      }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    });

  const clearMidTurnUnreportedTaskIds = (taskIds: ReadonlyArray<string>) =>
    Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
      let next: Set<string> | null = null;
      for (const taskId of taskIds) {
        if (!current.has(taskId)) continue;
        if (next === null) next = new Set(current);
        next.delete(taskId);
      }
      return next ?? current;
    });

  const sessionHasPendingBackgroundWork = Effect.gen(function* () {
    if (!ctx.cell.postSettleContinuationEnabled) return false;
    if ((yield* Ref.get(wakeBuffer)).length > 0) return true;
    if ((yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0) return true;
    if (yield* Ref.get(continuationRequested)) return true;
    if ((yield* Ref.get(runningBackgroundTaskIds)).size > 0) return true;
    const active = yield* Ref.get(activeTurn);
    if (
      active !== null &&
      [...active.subagents.values()].some(acpSubagentHasPendingBackgroundWork)
    ) {
      return true;
    }
    const carryover = yield* Ref.get(carryoverSubagents);
    if (carryover !== null && carryover.subagents.some(acpSubagentHasPendingBackgroundWork)) {
      return true;
    }
    return false;
  });

  return {
    hasDeferredBackgroundWork,
    reconcileSubagents,
    hasSurvivingBackgroundWork,
    rearmDeferredFinalize,
    markAwaitingBackgroundHydration,
    markPendingInjectedReport,
    clearMidTurnUnreportedTaskIds,
    sessionHasPendingBackgroundWork,
  } satisfies Pick<
    AcpOps,
    | "hasDeferredBackgroundWork"
    | "reconcileSubagents"
    | "hasSurvivingBackgroundWork"
    | "rearmDeferredFinalize"
    | "markAwaitingBackgroundHydration"
    | "markPendingInjectedReport"
    | "clearMidTurnUnreportedTaskIds"
    | "sessionHasPendingBackgroundWork"
  >;
}

export function makeAcpContinuationOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { continuationRequests, driver, flavor } = ctx.adapter;
  const {
    continuationPermit,
    continuationClosed,
    stoppedRunQuarantine,
    continuationRequested,
    lastTurnRoute,
    continuationGeneration,
    wakeReports,
    endedBackgroundTaskIds,
    suppressPostSettleMonitorPrompt,
    activeTurn,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    activeSessionId,
    runningBackgroundTaskIds,
    wakeBuffer,
    detachedBackgroundCommands,
  } = ctx.state;

  const offerContinuationRun = Effect.fnUntraced(function* (_sessionId: string) {
    if (continuationRequests === undefined) {
      return false;
    }
    const pending = yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        if (yield* Ref.get(continuationClosed)) return Option.none();
        if (yield* Ref.get(stoppedRunQuarantine)) return Option.none();
        if (yield* Ref.get(continuationRequested)) return Option.none();
        const route = yield* Ref.get(lastTurnRoute);
        if (route === null) return Option.none();
        yield* Ref.set(continuationRequested, true);
        const generation = yield* Ref.updateAndGet(continuationGeneration, (value) => value + 1);
        const reports = yield* Ref.modify(wakeReports, ({ reports }) => [
          reports,
          { reports, offered: new Set(reports.keys()) },
        ]);
        return Option.some({ route, generation, reports });
      }),
    );
    if (Option.isNone(pending)) return false;
    const { route, generation, reports } = pending.value;
    const notification = backgroundWorkNotification([...reports.values()]);
    yield* Effect.logInfo("orchestration-v2.acp-wake-turn-detected", {
      driver,
      providerSessionId: input.providerSessionId,
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
    });
    yield* continuationRequests.offer({
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
      driver,
      detail: null,
      ...(notification === null ? {} : { notification }),
      clearIfCurrent: () =>
        continuationPermit.withPermit(
          Effect.gen(function* () {
            if ((yield* Ref.get(continuationGeneration)) === generation) {
              yield* Ref.set(continuationRequested, false);
            }
          }),
        ),
      dispatchIfCurrent: (effect) =>
        continuationPermit.withPermit(
          Effect.gen(function* () {
            const clearIfOwner = Effect.gen(function* () {
              if ((yield* Ref.get(continuationGeneration)) === generation) {
                yield* Ref.set(continuationRequested, false);
              }
            });
            if (yield* Ref.get(stoppedRunQuarantine)) {
              yield* clearIfOwner;
              return Option.none();
            }
            if ((yield* Ref.get(continuationGeneration)) !== generation) {
              return Option.none();
            }
            if (!(yield* Ref.get(continuationRequested))) return Option.none();
            // Retain the dispatch flag until continuation starts so late frames cannot enqueue duplicates.
            const exit = yield* Effect.exit(effect);
            if (Exit.isFailure(exit)) {
              yield* clearIfOwner;
              return yield* Effect.failCause(exit.cause);
            }
            return Option.some(exit.value);
          }),
        ),
    });
    return true;
  });

  const applyLateBackgroundMutation = Effect.fnUntraced(function* (
    sessionId: string,
    mutation: {
      readonly taskId: string;
      readonly status: "running" | "completed" | "failed";
    },
  ) {
    const taskAlreadyEnded = (yield* Ref.get(endedBackgroundTaskIds)).has(mutation.taskId);
    yield* ctx.ops.applyBackgroundTaskMutationRunning(mutation);
    if (mutation.status === "running") {
      if (taskAlreadyEnded && acpPostSettleMonitorPromptShouldSuppress(mutation)) {
        yield* Ref.set(suppressPostSettleMonitorPrompt, true);
      }
      return;
    }
    // Only a new terminal may un-suppress output; re-delivery must not revive monitor ACK chatter.
    if (!taskAlreadyEnded) {
      yield* Ref.set(suppressPostSettleMonitorPrompt, false);
    }
    const activeContext = yield* Ref.get(activeTurn);
    if (activeContext !== null && !activeContext.finalized) {
      const handled = yield* Ref.get(handledBackgroundTaskIdsInActiveTurn);
      if (
        !activeContext.promptSettled &&
        !handled.has(mutation.taskId) &&
        activeContext.toolCallIdsByBackgroundTaskId.has(mutation.taskId)
      ) {
        yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) =>
          new Set(current).add(mutation.taskId),
        );
      }
      return;
    }
    if (
      ctx.cell.postSettleContinuationEnabled &&
      (yield* Ref.get(activeSessionId)) === sessionId &&
      (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
      (yield* Ref.get(wakeBuffer)).some((notification) =>
        acpPostSettleContinuationOfferEvidence(notification, flavor),
      )
    ) {
      yield* offerContinuationRun(sessionId);
    }
  });

  // Structured task ends are authoritative, but emitting before prompt
  // settlement marks the result handled and suppresses its continuation.
  const finishRegisteredBackgroundTool = Effect.fnUntraced(function* (mutation: {
    readonly taskId: string;
    readonly status: "completed" | "failed";
    readonly output?: string;
  }) {
    const context = yield* ctx.ops.backgroundCommandTurn(mutation.taskId);
    if (context === undefined || !context.promptSettled) return;
    const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
    const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
    if (tool === undefined) return;
    const status = toolStatus(tool.status);
    if (
      status !== "pending" &&
      status !== "running" &&
      !context.backgroundCommands.has(mutation.taskId)
    ) {
      return;
    }
    context.awaitingBackgroundHydration.delete(mutation.taskId);
    const finished = { ...tool, status: mutation.status };
    yield* ctx.cell.emitTool(
      context,
      mutation.output === undefined
        ? finished
        : ctx.ops.setToolOutputText(finished, mutation.output),
      mutation.status,
    );
    yield* ctx.ops.rearmDeferredFinalize(context);
  });

  // Output and replays for a detached command land on its row, not in the wake buffer.
  const projectDetachedBackgroundCommand = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    active: ActiveAcpTurn | null,
  ) {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
    if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
    const owner = [...(yield* Ref.get(detachedBackgroundCommands)).values()].find(
      (turn) => turn.tools.get(update.toolCallId)?.backgroundCommandTaskId !== undefined,
    );
    if (owner === undefined) return false;
    for (const event of parseSessionUpdateEvent(notification).events) {
      if (event._tag === "ToolCallUpdated") yield* ctx.cell.emitTool(owner, event.toolCall);
    }
    return true;
  });

  const bufferPostSettleWake = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    if (!ctx.cell.postSettleContinuationEnabled || continuationRequests === undefined) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    if (yield* Ref.get(stoppedRunQuarantine)) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    const rootSessionId = yield* Ref.get(activeSessionId);
    if (rootSessionId === null || notification.sessionId !== rootSessionId) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    if (!acpPostSettleWakeEvidence(notification, flavor)) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    const update = notification.update;
    let alreadyHandledToolUpdate = false;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      yield* ctx.ops.trackRunningBackgroundTools(notification);
      // Long-timeout get_command_or_subagent_output consumption ends with TaskOutput alone.
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const proposedPlanMarkdown = flavor.extractProposedPlanMarkdown?.(toolCall);
        if (proposedPlanMarkdown !== undefined && proposedPlanMarkdown.length > 0) {
          yield* ctx.ops.captureProposedPlan({ planMarkdown: proposedPlanMarkdown });
        }
        const toolTaskId = flavor.extractBackgroundTaskId?.(toolCall);
        if (
          toolTaskId !== undefined &&
          (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(toolTaskId)
        ) {
          alreadyHandledToolUpdate = true;
        }
        if (flavor.extractBackgroundTaskCompletion !== undefined) {
          for (const completion of flavor.extractBackgroundTaskCompletion(toolCall)) {
            alreadyHandledToolUpdate =
              alreadyHandledToolUpdate ||
              (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(completion.taskId);
            yield* ctx.ops.applyBackgroundTaskMutationRunning(completion);
          }
        }
      }
    }
    const backgroundWorkRunning = (yield* Ref.get(runningBackgroundTaskIds)).size > 0;
    const handledInTurnCount = (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size;
    // Chunks carry no task id: while an unpolled completion awaits its report, keep them.
    const isInTurnHandledAgentChatter =
      handledInTurnCount > 0 &&
      (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk");
    // Grok re-prompts for each post-settle monitor event; retaining them would replay the whole burst.
    let buffered = false;
    if (
      !alreadyHandledToolUpdate &&
      !isInTurnHandledAgentChatter &&
      acpPostSettleWakeShouldBuffer(notification, backgroundWorkRunning)
    ) {
      yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
      buffered = true;
    }
    if (!acpPostSettleContinuationOfferEvidence(notification, flavor)) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    if (backgroundWorkRunning) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    if (alreadyHandledToolUpdate) {
      if (!(yield* Ref.get(continuationRequested))) {
        yield* Ref.set(wakeBuffer, []);
      }
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    // Preserve wake frames for other tasks until their completion offers.
    if (isInTurnHandledAgentChatter) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    return {
      buffered,
      offerContinuation: true,
      stopProcessing: true,
    };
  });
  return {
    offerContinuationRun,
    applyLateBackgroundMutation,
    finishRegisteredBackgroundTool,
    projectDetachedBackgroundCommand,
    bufferPostSettleWake,
  } satisfies Pick<
    AcpOps,
    | "offerContinuationRun"
    | "applyLateBackgroundMutation"
    | "finishRegisteredBackgroundTool"
    | "projectDetachedBackgroundCommand"
    | "bufferPostSettleWake"
  >;
}
