import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  ThreadId,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type { AcpToolCallState } from "./runtimeModel.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import { toolStatus } from "./acpToolProjection.ts";
import { acpPerTurnPromptUsage } from "./acpUsage.ts";
import {
  acpSubagentStatusBlocksTurnSettlement,
  isCompactCommand,
  isCompactionMessage,
} from "./acpAdapterHelpers.ts";
import {
  acpPostSettleContinuationOfferEvidence,
  acpCompletedTurnShouldTerminalizeTool,
} from "./acpPostSettle.ts";
import { confirmInstructions } from "./acpInstructionDelivery.ts";
import type { AcpOps, AcpSessionContext, ActiveAcpTurn } from "./acpSession.ts";
import { acpSubagentHasPendingBackgroundWork } from "./acpSubagents.ts";

// Grok summaries can trail hydrated tools by over two seconds; shorter waits split the wake.
const ACP_DEFERRED_FINALIZE_DEBOUNCE: Duration.Input = "3000 millis";

// A model can stay silent this long before the first token of a reply the agent started itself.
const ACP_OPEN_REPLY_QUIET_LIMIT: Duration.Input = "2 minutes";

// An agent shutting down can answer its prompt `cancelled` just before its process exits.
const ACP_UNREQUESTED_CANCEL_EXIT_GRACE: Duration.Input = "3 seconds";

export function makeAcpTurnFinalizeOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { driver, flavor, mcpSessions, idAllocator } = ctx.adapter;
  const {
    continuationPermit,
    continuationGeneration,
    stoppedRunQuarantine,
    interruptedToolCallIds,
    wakeBuffer,
    wakeReports,
    noWakeReports,
    continuationRequested,
    runningBackgroundTaskIds,
    detachedBackgroundCommands,
    midTurnUnreportedCompletedTaskIds,
    carryoverSubagents,
    lastTurnRoute,
    activeSelection,
    configuredModes,
    textEmissionPermit,
    compactsContext,
    contextUsageBySessionId,
    providerThreadByNativeSessionId,
    activeSessionId,
    activeTurn,
    steerInjections,
  } = ctx.state;

  const providerTurnPayload = (
    context: ActiveAcpTurn,
    status: OrchestrationV2ProviderTurn["status"],
    completedAt: DateTime.Utc | null,
  ): OrchestrationV2ProviderTurn => ({
    id: context.providerTurnId,
    providerThreadId: context.input.providerThread.id,
    nodeId: context.input.rootNodeId,
    runAttemptId: context.input.attemptId,
    nativeTurnRef: { driver, nativeId: context.nativeTurnId, strength: "weak" },
    ordinal: context.input.providerTurnOrdinal,
    status,
    startedAt: context.startedAt,
    completedAt,
    ...(status === "running" || status === "pending"
      ? {}
      : {
          // Prompt usage comes from declared per-turn wire counters or a pooled sideband.
          turnTokenUsage: acpPerTurnPromptUsage(
            context.promptUsage,
            context.subagents.size > 0,
            status,
            flavor.geminiPromptUsage,
            context.reportedPromptUsageSegments === context.promptSequence,
          ),
        }),
  });

  const terminalizeOpenRunOwnedItems = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    options: { readonly terminalizeSubagents: boolean },
  ) {
    for (const tool of context.tools.values()) {
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running" || status === "waiting") {
        yield* ctx.cell.emitTool(context, tool, "interrupted");
      }
    }
    if (!options.terminalizeSubagents) return;
    for (const subagent of context.subagents.values()) {
      yield* ctx.ops.terminalizeSubagentTools(subagent);
      if (subagent.task.status !== "running" && subagent.task.status !== "pending") {
        continue;
      }
      yield* ctx.ops.emitSubagent(context, {
        nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: "interrupted",
        childSessionId: subagent.childSessionId,
        result: subagent.task.result,
        suppressNormalTool: true,
      });
    }
  });

  const terminalizeOpenForegroundTools = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "completed" | "failed" = "completed",
    options?: { readonly unstartedOnly?: boolean },
  ) {
    for (const tool of context.tools.values()) {
      if (
        !acpCompletedTurnShouldTerminalizeTool(tool, {
          ...flavor,
          extractSubagentUpdate: ctx.ops.extractSubagentUpdate,
        })
      )
        continue;
      if (options?.unstartedOnly === true && tool.status !== "pending") continue;
      yield* ctx.cell.emitTool(context, tool, status);
    }
  });

  const quarantineStoppedRun = Effect.fnUntraced(function* () {
    yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(continuationGeneration, (value) => value + 1);
        yield* Ref.set(stoppedRunQuarantine, true);
        yield* Ref.set(interruptedToolCallIds, null);
        yield* Ref.set(wakeBuffer, []);
        yield* Ref.set(wakeReports, noWakeReports);
        yield* Ref.set(continuationRequested, false);
        yield* Ref.set(runningBackgroundTaskIds, new Set());
        yield* Ref.set(detachedBackgroundCommands, new Map());
        yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
        const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
        if (previousCarryover !== null) {
          yield* Effect.forEach(
            previousCarryover.subagents,
            ctx.ops.stopSubagentTranscriptFollower,
            {
              discard: true,
            },
          );
        }
        yield* Ref.set(lastTurnRoute, null);
      }),
    );
  });

  // Re-applying the thread's mode would undo a deliberate exit, such as leaving plan mode once
  // the plan was approved. Report it instead, so picking the old mode again is a real change.
  const reportAgentModeChanges = Effect.fnUntraced(function* (threadId: ThreadId) {
    const selection = yield* Ref.get(activeSelection);
    if (selection === null || selection.options === undefined) return;
    const configured = yield* Ref.get(configuredModes);
    const live = yield* ctx.ops.readModes;
    const changes: Array<{ id: string; from: string; to: string }> = [];
    const options = selection.options.map((option) => {
      const value = live.get(option.id);
      if (
        value === undefined ||
        typeof option.value !== "string" ||
        value === configured.get(option.id) ||
        value === option.value
      ) {
        return option;
      }
      changes.push({ id: option.id, from: option.value, to: value });
      return { ...option, value };
    });
    if (changes.length === 0) return;
    yield* Ref.set(activeSelection, { ...selection, options });
    yield* Ref.set(configuredModes, live);
    yield* ctx.ops.emitProviderEvent({
      type: "thread_model_selection.updated",
      driver,
      threadId,
      instanceId: selection.instanceId,
      changes,
    });
  });

  const finalizeTurn = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "completed" | "interrupted" | "failed" | "cancelled",
    failure?: OrchestrationV2ProviderFailure,
    options?: {
      readonly childTurnsContinue?: boolean;
      readonly threadDisposition?: "reusable" | "broken";
      readonly keepsBackgroundWork?: boolean;
    },
  ): Effect.fn.Return<void> {
    if (context.finalized) return;
    ctx.cell.runtime.flushPromptUsage?.();
    const settledStatus = context.interrupted ? "interrupted" : status;
    // Some agents answer the prompt only after the turn settles; a completed turn read it.
    if (settledStatus === "completed") confirmInstructions(context.openingInstructions);
    const threadDisposition = options?.threadDisposition ?? "reusable";
    context.finalizedStatus = settledStatus;
    context.finalized = true;
    const watchdog = context.inactivityWatchdog;
    context.inactivityWatchdog = undefined;
    if (watchdog !== undefined) {
      yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
    }
    const directStopQuarantine = yield* Ref.get(stoppedRunQuarantine);
    if (flavor.subagentsIdleOnTurnCompletion === true) {
      for (const subagent of context.subagents.values()) {
        if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) continue;
        yield* ctx.ops.emitSubagent(context, {
          nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
          prompt: subagent.task.prompt,
          title: subagent.task.title,
          model: subagent.task.model,
          status: settledStatus === "completed" ? "idle" : settledStatus,
          childSessionId: subagent.childSessionId,
          result: null,
        });
      }
    }
    if (settledStatus === "completed") {
      yield* terminalizeOpenForegroundTools(context);
    } else if (settledStatus === "interrupted" || settledStatus === "cancelled") {
      // Nothing owns a cancelled turn's open tools afterwards, not even the agent's exit.
      yield* terminalizeOpenRunOwnedItems(context, {
        terminalizeSubagents: directStopQuarantine,
      });
      if (
        context.interrupted &&
        !directStopQuarantine &&
        options?.keepsBackgroundWork !== true &&
        ctx.cell.postSettleContinuationEnabled &&
        ctx.cell.rootForegroundWork === undefined
      ) {
        // Ended tools count too: an agent can report the same end before and after its prompt returns.
        const ids = new Set<string>();
        for (const tool of context.tools.values()) {
          if (ctx.ops.extractSubagentUpdate(tool) === undefined) ids.add(tool.toolCallId);
        }
        yield* Ref.set(interruptedToolCallIds, { sessionId: context.nativeThreadId, ids });
      }
    }
    // A failed turn's commands, and ones that outlive the turn, get no later update here.
    yield* ctx.ops.flushToolOutput(context);
    yield* mcpSessions.clearToolResults(context.input.threadId);
    yield* ctx.ops.closeTextStreams(context);
    // Ingestion may stop at turn.terminal, before a delayed flush would run.
    yield* textEmissionPermit.withPermit(
      Effect.forEach(context.subagents.values(), ctx.ops.flushPendingSubagentAssistant, {
        discard: true,
      }),
    );
    if (settledStatus !== "failed") {
      yield* ctx.ops.emitProviderRetry(context, settledStatus);
    }
    if (
      compactsContext &&
      isCompactCommand(context.input.message) &&
      settledStatus === "completed"
    ) {
      yield* ctx.ops.markSessionCompacted(context.nativeThreadId);
    }
    const now = yield* DateTime.now;
    if (
      compactsContext &&
      isCompactionMessage(context.input.message) &&
      settledStatus === "completed" &&
      !context.tools.keys().some((id) => id.startsWith("acp-compaction:"))
    ) {
      context.contextUsage = null;
      yield* Ref.update(contextUsageBySessionId, (current) => {
        const updated = new Map(current);
        updated.delete(context.nativeThreadId);
        return updated;
      });
      const nativeItemId = `${context.nativeTurnId}:compaction`;
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
          parentItemId: null,
          ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
          type: "compaction",
          driver,
          status: "completed",
          title: "Context compacted",
          startedAt: context.startedAt,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
    yield* reportAgentModeChanges(context.input.threadId);
    const turn = providerTurnPayload(context, settledStatus, now);
    yield* ctx.ops.emitProviderEvent({
      type: "provider_turn.updated",
      driver,
      threadId: context.input.threadId,
      providerTurn: turn,
    });
    const updatedProviderThread: OrchestrationV2ProviderThread = {
      ...context.input.providerThread,
      providerSessionId: input.providerSessionId,
      status: threadDisposition === "broken" ? "error" : "active",
      lastRunOrdinal: context.input.runOrdinal,
      firstRunOrdinal: context.input.providerThread.firstRunOrdinal ?? context.input.runOrdinal,
      contextUsage: context.contextUsage,
      nativeMetadata: context.nativeMetadata,
      updatedAt: now,
    };
    yield* Ref.update(providerThreadByNativeSessionId, (current) =>
      new Map(current).set(context.nativeThreadId, updatedProviderThread),
    );
    yield* ctx.ops.emitProviderEvent({
      type: "provider_thread.updated",
      driver,
      providerThread: updatedProviderThread,
    });
    const childTurnsContinue = settledStatus === "failed" && options?.childTurnsContinue === true;
    yield* ctx.ops.emitProviderEvent(
      settledStatus === "failed"
        ? {
            type: "turn.terminal",
            driver,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: context.input.runOrdinal,
            failureItemOrdinal: yield* ctx.ops.resolveItemOrdinal(
              context,
              `terminal-failure:${context.providerTurnId}`,
            ),
            status: settledStatus,
            ...(childTurnsContinue ? { childTurnsContinue: true } : {}),
            failure: failure ?? makeProviderFailure({ class: "provider_error" }),
            ...(context.providerRetry === undefined
              ? {}
              : {
                  retry: context.providerRetry.retry,
                  retryStartedAt: context.providerRetry.startedAt,
                }),
            threadDisposition,
          }
        : {
            type: "turn.terminal",
            driver,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: context.input.runOrdinal,
            status: settledStatus,
            failure: null,
            threadDisposition,
          },
    );
    const subagentsRequiringCarryover = [...context.subagents.values()].filter(
      acpSubagentHasPendingBackgroundWork,
    );
    if (subagentsRequiringCarryover.length > 0 && !directStopQuarantine) {
      const sessionId = yield* Ref.get(activeSessionId);
      if (sessionId !== null) {
        yield* Ref.set(carryoverSubagents, {
          sessionId,
          projectsLateTerminals: settledStatus === "completed" || childTurnsContinue,
          subagents: subagentsRequiringCarryover,
        });
      }
    }
    yield* Ref.set(activeTurn, null);
    // Until now, a late chunk or repeated update could still rewrite the turn's row.
    ctx.ops.releaseEndedTerminalOutput();
    if (settledStatus === "completed" && !directStopQuarantine) {
      yield* ctx.ops.detachBackgroundCommands(context);
    }
    steerInjections.clear();
    if (
      ctx.cell.postSettleContinuationEnabled &&
      settledStatus === "completed" &&
      !directStopQuarantine &&
      (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
      (yield* Ref.get(wakeBuffer)).some((notification) =>
        acpPostSettleContinuationOfferEvidence(notification, flavor),
      )
    ) {
      const sessionId = yield* Ref.get(activeSessionId);
      if (sessionId !== null) {
        yield* ctx.ops.offerContinuationRun(sessionId);
      }
    }
    if (settledStatus !== "completed") {
      yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
    }
    yield* Deferred.succeed(context.completed, undefined).pipe(Effect.ignore);
  });
  return {
    providerTurnPayload,
    terminalizeOpenForegroundTools,
    quarantineStoppedRun,
    finalizeTurn,
  } satisfies Pick<
    AcpOps,
    | "providerTurnPayload"
    | "terminalizeOpenForegroundTools"
    | "quarantineStoppedRun"
    | "finalizeTurn"
  >;
}

export function makeAcpDeferredFinalizeOps(ctx: AcpSessionContext) {
  const { flavor, options } = ctx.adapter;
  const { sessionScope, runtimeCallbackPermit } = ctx.state;

  // Checks and claims the turn while no native callback is mid-projection. It publishes after
  // releasing the permit, since a child's terminal can still join a turn being finalized.
  const finalizeBetweenCallbacks = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    shouldFinalize: Effect.Effect<boolean>,
  ) {
    const finalizing = yield* runtimeCallbackPermit.withPermit(
      Effect.gen(function* () {
        if (!(yield* shouldFinalize)) return undefined;
        return yield* ctx.ops
          .finalizeTurn(context, context.promptSettledStatus ?? "completed")
          .pipe(Effect.forkChild({ startImmediately: true }));
      }),
    );
    if (finalizing !== undefined) yield* Fiber.join(finalizing);
  });

  const scheduleDeferredFinalize = Effect.fn("scheduleDeferredFinalize")(function* (
    context: ActiveAcpTurn,
  ) {
    if (!ctx.cell.defersFinalizeForBackgroundWork) return;
    if (!context.promptSettled || context.finalized || context.interrupted) return;
    if (ctx.ops.hasDeferredBackgroundWork(context)) return;
    context.backgroundFinalizeGeneration += 1;
    const generation = context.backgroundFinalizeGeneration;
    const replyOpen = context.replyOpen;
    const debounce = replyOpen ? ACP_OPEN_REPLY_QUIET_LIMIT : ACP_DEFERRED_FINALIZE_DEBOUNCE;
    yield* Effect.gen(function* () {
      yield* Effect.sleep(debounce);
      yield* finalizeBetweenCallbacks(
        context,
        Effect.gen(function* () {
          const stillCurrent = () =>
            !context.finalized &&
            !context.interrupted &&
            context.backgroundFinalizeGeneration === generation &&
            !ctx.ops.hasDeferredBackgroundWork(context);
          if (!stillCurrent()) return false;
          // A child may have woken during the debounce without a root session update.
          if (flavor.subagentsOutlivingPrompt !== undefined) {
            yield* ctx.ops.reconcileSubagents(context, "wake");
            if (!stillCurrent()) return false;
          }
          const pendingReply =
            !replyOpen && flavor.hasPendingReply !== undefined
              ? yield* flavor.hasPendingReply(context.nativeThreadId)
              : false;
          if (!stillCurrent()) return false;
          if (pendingReply) {
            context.replyOpen = true;
            yield* ctx.cell.scheduleDeferredFinalize(context);
            return false;
          }
          return true;
        }),
      );
    }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    yield* options.testHooks?.onDeferredFinalizeScheduled?.(debounce) ?? Effect.void;
  });

  const schedulePostSettleHoldExpiry = Effect.fn("AcpAdapterV2.schedulePostSettleHoldExpiry")(
    function* (context: ActiveAcpTurn) {
      const hold = flavor.postSettleCommandHold;
      if (hold === undefined) return;
      if (!context.promptSettled || context.finalized) return;
      const timeoutMillis = Duration.toMillis(hold.timeout);
      const isRunningCommand = (tool: AcpToolCallState) =>
        toolStatus(tool.status) === "running" && hold.isCommand(tool);
      let quietSince = yield* Clock.currentTimeMillis;
      // Armed even without a command yet: a pending reply can still start one.
      yield* Effect.gen(function* () {
        while (!context.finalized) {
          quietSince = Math.max(quietSince, context.lastProgressAt);
          const now = yield* Clock.currentTimeMillis;
          const remaining = quietSince + timeoutMillis - now;
          if (remaining > 0) {
            yield* Effect.sleep(Duration.millis(remaining));
            continue;
          }
          yield* finalizeBetweenCallbacks(
            context,
            Effect.sync(
              () =>
                // A callback that ran while this waited for the permit may have reported progress.
                !context.finalized &&
                context.lastProgressAt <= quietSince &&
                context.tools.values().some(isRunningCommand) &&
                !ctx.ops.hasDeferredBackgroundWork(context, isRunningCommand),
            ),
          );
          // Something else still holds the turn; count silence again once it clears.
          quietSince = now;
        }
      }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    },
  );

  /** Nobody stopped this turn. If the agent exits within the grace, its exit fails the turn. */
  const scheduleUnrequestedCancelFinalize = Effect.fn(
    "AcpAdapterV2.scheduleUnrequestedCancelFinalize",
  )(function* (context: ActiveAcpTurn) {
    context.promptSettled = true;
    context.promptSettledStatus = "cancelled";
    const generation = context.backgroundFinalizeGeneration;
    yield* Effect.sleep(ACP_UNREQUESTED_CANCEL_EXIT_GRACE).pipe(
      Effect.andThen(
        finalizeBetweenCallbacks(
          context,
          Effect.sync(
            () => !context.finalized && context.backgroundFinalizeGeneration === generation,
          ),
        ),
      ),
      Effect.forkIn(sessionScope),
    );
    yield* (
      options.testHooks?.onDeferredFinalizeScheduled?.(ACP_UNREQUESTED_CANCEL_EXIT_GRACE) ??
      Effect.void
    );
  });
  return {
    scheduleDeferredFinalize,
    schedulePostSettleHoldExpiry,
    scheduleUnrequestedCancelFinalize,
  } satisfies Pick<
    AcpOps,
    | "scheduleDeferredFinalize"
    | "schedulePostSettleHoldExpiry"
    | "scheduleUnrequestedCancelFinalize"
  >;
}
