import { emitClaudeNotice } from "./ClaudeAdapterV2.notice.ts";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type {
  ActiveClaudeTurnContext,
  ClaudeMessageUsage,
  ClaudeLiveQueryContext,
  ActiveClaudeSubagent,
} from "./ClaudeAdapterV2.types.ts";
import * as DateTime from "effect/DateTime";
import { defersClaudeGoalCheck } from "./ClaudeAdapterV2.background.ts";
import { claudeAutoCompactThreshold, claudeProviderTurnTokenUsage } from "./claudeTurnResult.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import * as Ref from "effect/Ref";
import {
  makeProviderRetryTurnItem,
  makeProviderFailure,
  PROVIDER_RETRY_BUDGET_MS,
} from "@hobotnica/provider-core/server/failure";
import * as Fiber from "effect/Fiber";
import type {
  OrchestrationV2ProviderFailure,
  MessageId,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
} from "@hobotnica/contracts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import { makeProviderTextDeltaCoalescer } from "@hobotnica/provider-core/server/textDeltaCoalescer";
import {
  buildAssistantArtifacts,
  joinFallbackText,
  claudePromptLifecycle,
  claudeEchoedPromptUuids,
} from "./ClaudeAdapterV2.turn.ts";
import {
  addClaudeLedgerUsage,
  normalizeClaudeTurnTokenUsage,
} from "../../provider/ClaudeTurnTokenUsage.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Cause from "effect/Cause";
import { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import { claudeProcessExitFailure } from "./ClaudeAdapterV2.failures.ts";

export function makeClaudeTurnWatches(ctx: ClaudeSessionContext) {
  const { claudeContextWindow } = ctx.adapter;
  const { providerRetries, activeTurn, interruptedTurns, queryContext } = ctx.state;

  // Usage without input is a placeholder, not a context measurement.
  const emitContextUsage = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    usage: ClaudeMessageUsage | number,
    requestStarted = false,
  ) {
    const now = yield* DateTime.now;
    // Only message_start marks the request start; an assistant snapshot
    // arrives after generation, so it leaves the cache expiry unknown.
    if (requestStarted && context.streamUsage !== null) context.streamUsage.requestedAt = now;
    const maxTokens = claudeContextWindow(context.input.modelSelection);
    const tokenUsage =
      typeof usage === "number"
        ? {
            usedTokens: usage,
            maxTokens,
            ...claudeAutoCompactThreshold(context.autoCompactWindow, maxTokens),
            updatedAt: DateTime.formatIso(now),
          }
        : claudeProviderTurnTokenUsage(
            usage,
            maxTokens,
            DateTime.formatIso(now),
            context.autoCompactWindow,
            context.streamUsage?.requestedAt,
          );
    if ("inputTokens" in tokenUsage) {
      if (tokenUsage.inputTokens <= 0) return;
      context.compactionTokens = undefined;
    }
    yield* ctx.ops.emitProviderEvent({
      type: "provider_turn.updated",
      driver: CLAUDE_PROVIDER,
      threadId: context.input.threadId,
      providerTurn: {
        id: context.providerTurnId,
        providerThreadId: context.input.providerThread.id,
        nodeId: context.input.rootNodeId,
        runAttemptId: context.input.attemptId,
        nativeTurnRef: strongNativeRef(CLAUDE_PROVIDER, context.nativeTurnId),
        ordinal: context.providerTurnOrdinal,
        status: "running",
        startedAt: context.startedAt,
        completedAt: null,
        tokenUsage,
        ...(context.executedModel === undefined ? {} : { model: context.executedModel }),
      },
    });
  });

  // Claude has no recovered frame; the next assistant message proves recovery.
  // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
  const completeProviderRetry = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    updatedAt: DateTime.Utc,
  ) {
    const providerRetry = yield* Ref.modify(providerRetries, (current) => {
      const retry = current.get(context.providerTurnId);
      if (retry === undefined) {
        return [undefined, current] as const;
      }
      const updated = new Map(current);
      updated.delete(context.providerTurnId);
      return [retry, updated] as const;
    });
    if (providerRetry === undefined) {
      return;
    }
    yield* Fiber.interrupt(providerRetry.expiryWatch);
    yield* ctx.ops
      .emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: makeProviderRetryTurnItem({
          driver: CLAUDE_PROVIDER,
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          itemOrdinal: providerRetry.itemOrdinal,
          failure: providerRetry.failure,
          retry: providerRetry.retry,
          status: "completed",
          startedAt: providerRetry.startedAt,
          updatedAt,
        }),
      })
      .pipe(Effect.withSpan("ClaudeAdapterV2.completeProviderRetry"));
  });

  // A hung request can take many minutes per attempt, so the budget is silence since
  // the latest attempt. The CLI's own max_retries bounds a run of quick failed attempts.
  const failExpiredProviderRetry = Effect.fn("ClaudeAdapterV2.failExpiredProviderRetry")(function* (
    context: ActiveClaudeTurnContext,
    attemptAt: DateTime.Utc,
  ) {
    const currentRetry = Effect.gen(function* () {
      const retry = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
      return (yield* Ref.get(activeTurn)) === context ? retry : undefined;
    });
    const retry = yield* currentRetry;
    if (retry?.lastAttemptAt !== attemptAt) return;
    // Once the stop is sent, a later attempt in the same window must not skip forced settlement.
    yield* failStalledTurn(
      context,
      { ...retry.failure, retryable: false },
      Effect.map(currentRetry, (current) => current?.startedAt === retry.startedAt),
    );
  });

  // Partial messages are on, so a started prompt or a sent request streams within seconds.
  // A gateway can hold the request open without ever letting the CLI time out and retry.
  const failUnansweredRequest = Effect.fn("ClaudeAdapterV2.failUnansweredRequest")(function* (
    context: ActiveClaudeTurnContext,
    since: DateTime.Utc,
  ) {
    const isUnanswered = Effect.map(
      Ref.get(activeTurn),
      (active) => active === context && context.unansweredRequestSince === since,
    );
    if (!(yield* isUnanswered)) return;
    yield* failStalledTurn(
      context,
      makeProviderFailure({
        class: "transport_error",
        code: "claude_request_unanswered",
        message: `Claude sent nothing for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`,
        retryable: false,
      }),
      // Once the stop is sent, a frame clearing the silence must not skip forced settlement.
      Effect.map(Ref.get(activeTurn), (active) => active === context),
    );
  });

  const clearUnansweredRequestWatch = (context: ActiveClaudeTurnContext) => {
    const watch = context.unansweredRequestWatch;
    context.unansweredRequestWatch = undefined;
    return watch === undefined ? Effect.void : Fiber.interrupt(watch);
  };

  const failStalledTurn = Effect.fn("ClaudeAdapterV2.failStalledTurn")(function* (
    context: ActiveClaudeTurnContext,
    failure: OrchestrationV2ProviderFailure,
    stillStalled: Effect.Effect<boolean>,
  ) {
    // A user Stop already in flight keeps its interrupted outcome.
    if ((yield* Ref.get(interruptedTurns)).has(context.providerTurnId)) return;
    context.retryBudgetFailure = failure;
    const liveQuery = yield* Ref.get(queryContext);
    yield* ctx.ops
      .interruptTurn({
        providerThread: context.input.providerThread,
        providerTurnId: context.providerTurnId,
      })
      .pipe(
        Effect.timeoutOption(ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS),
        Effect.catch((cause) =>
          Effect.logWarning("orchestration-v2.claude-retry-budget-stop-failed", { cause }),
        ),
      );
    if (liveQuery === null || !(yield* stillStalled)) return;
    // The CLI did not confirm the stop; settle the turn without it.
    const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
      current?.query === liveQuery.query ? [true, null] : [false, current],
    );
    if (!ownedLiveQuery) return;
    liveQuery.stopping = true;
    yield* liveQuery.query.close.pipe(
      Effect.timeoutOption(ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS),
      Effect.ignore,
    );
    yield* ctx.ops.settleExclusively(
      ctx.ops
        .finalizeActiveTurnAfterQueryExit(liveQuery)
        .pipe(
          Effect.andThen(
            ctx.ops.endSubagentCallsOfClosedQuery(liveQuery.nativeThreadId, "interrupted"),
          ),
        ),
    );
    yield* Deferred.succeed(liveQuery.closed, undefined);
  });

  return {
    emitContextUsage,
    completeProviderRetry,
    failExpiredProviderRetry,
    failUnansweredRequest,
    clearUnansweredRequestWatch,
  } satisfies Pick<
    ClaudeOps,
    | "emitContextUsage"
    | "completeProviderRetry"
    | "failExpiredProviderRetry"
    | "failUnansweredRequest"
    | "clearUnansweredRequestWatch"
  >;
}

export function* makeClaudeTurnText(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;
  const { activeTurn } = ctx.state;

  const ensureReasoningBlock = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    itemId: string,
  ) {
    if (!context.reasoning.blocks.has(itemId)) {
      context.reasoning.blocks.set(itemId, {
        startedAt: yield* DateTime.now,
        ordinal: yield* ctx.ops.resolveItemOrdinal(context, itemId),
        text: "",
      });
    }
  });

  const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: 50,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const context = yield* Ref.get(activeTurn);
        if (context === null || context.nativeTurnId !== update.turnId) return;
        const block = context.reasoning.blocks.get(update.itemId);
        if (block === undefined || update.text.length === 0) return;
        block.text = update.text;
        const now = yield* DateTime.now;
        yield* ctx.ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: update.itemId,
            }),
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId: context.input.rootNodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, update.itemId),
            parentItemId: null,
            ordinal: block.ordinal,
            type: "reasoning",
            title: "Thinking",
            text: update.text,
            streaming: !update.completed,
            status: update.completed ? "completed" : "running",
            startedAt: block.startedAt,
            completedAt: update.completed ? now : null,
            updatedAt: now,
          },
        });
      }),
  });

  const publishAssistantArtifacts = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly text: string;
    readonly status: "running" | "completed" | "interrupted";
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc;
    readonly createdAt?: DateTime.Utc;
    readonly finalAnswer?: boolean;
  }) {
    const ordinal = yield* ctx.ops.resolveItemOrdinal(input.context, input.nativeItemId);
    const artifacts = buildAssistantArtifacts({
      idAllocator,
      turnInput: input.context.input,
      providerTurnId: input.context.providerTurnId,
      nativeItemId: input.nativeItemId,
      text: input.text,
      ordinal,
      status: input.status,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
      ...(input.finalAnswer === undefined ? {} : { finalAnswer: input.finalAnswer }),
    });
    yield* Effect.all(
      [
        ctx.ops.emitProviderEvent({
          type: "node.updated",
          driver: CLAUDE_PROVIDER,
          node: artifacts.node,
        }),
        ctx.ops.emitProviderEvent({
          type: "message.updated",
          driver: CLAUDE_PROVIDER,
          message: artifacts.message,
        }),
        ctx.ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: artifacts.turnItem,
        }),
      ],
      { concurrency: 1 },
    );
  });

  const assistantDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: 50,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const context = yield* Ref.get(activeTurn);
        if (context === null || context.nativeTurnId !== update.turnId) return;
        const item = context.assistant.streamItems.get(update.itemId);
        if (item === undefined || update.text.length === 0) return;
        context.assistant.emittedNativeItemIds.add(update.itemId);
        yield* publishAssistantArtifacts({
          context,
          nativeItemId: update.itemId,
          text: update.text,
          status: update.completed ? item.status : "running",
          startedAt: item.startedAt,
          createdAt: item.startedAt,
          completedAt: yield* DateTime.now,
        });
      }),
  });

  // Streamed text no snapshot will complete ends where the stream stopped.
  const cutOffStreamedText = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
    for (const item of context.assistant.streamItems.values()) item.status = "interrupted";
    yield* assistantDeltas.flushTurn(context.nativeTurnId);
  });

  return {
    ensureReasoningBlock,
    reasoningDeltas,
    publishAssistantArtifacts,
    assistantDeltas,
    cutOffStreamedText,
  } satisfies Pick<
    ClaudeOps,
    | "ensureReasoningBlock"
    | "reasoningDeltas"
    | "publishAssistantArtifacts"
    | "assistantDeltas"
    | "cutOffStreamedText"
  >;
}

export function makeClaudeTurnFinalization(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;
  const {
    resultLedgerUsage,
    resultSources,
    deliveredAppContext,
    queryContext,
    sessionSubagentsByTaskId,
    sessionScope,
    subagentToolCalls,
    providerRetries,
    scheduledWakeupsByNativeThread,
    wakeEligibleBackgroundTasksByNativeThread,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    pendingBackgroundTasksByNativeThread,
    goalsByNativeThread,
    goalCheckedTurns,
    session,
    activeTurn,
    settledTurnByNativeThread,
    interruptedTurns,
    steeredTurns,
    wakeBuffers,
  } = ctx.state;
  const { input } = ctx;

  const emitSteerStatus = (
    context: ActiveClaudeTurnContext,
    messageId: MessageId,
    status: "pending" | "completed" | "cancelled",
  ) =>
    ctx.ops.emitProviderEvent({
      type: "steer.updated",
      driver: CLAUDE_PROVIDER,
      threadId: context.input.threadId,
      runId: context.input.runId,
      messageId,
      status,
    });

  // A held result's usage joins the steered segments once another result settles the turn.
  const absorbHeldResult = (context: ActiveClaudeTurnContext) => {
    if (context.heldResult === undefined) return;
    const { assistant } = context;
    if (assistant.fallbackText.length > 0) {
      assistant.earlierFallbackText = joinFallbackText(
        assistant.earlierFallbackText,
        assistant.fallbackText,
      );
      assistant.fallbackText = "";
    }
    context.steeredSegmentUsage.push(context.heldResult.usage);
    context.steeredLedgerUsage = addClaudeLedgerUsage(
      context.steeredLedgerUsage,
      resultLedgerUsage.get(context.heldResult),
    );
    context.heldResult = undefined;
  };

  const markSteersAccepted = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKMessage,
  ) {
    // Completed alone is not proof of acceptance: Claude also completes
    // prompts it never started.
    const lifecycle = claudePromptLifecycle(message);
    const accepted =
      lifecycle === null
        ? claudeEchoedPromptUuids(message)
        : lifecycle.state === "started"
          ? [lifecycle.uuid]
          : [];
    for (const uuid of accepted) {
      const steer = context.pendingSteers.get(uuid);
      if (steer === undefined) continue;
      context.pendingSteers.delete(uuid);
      // Claude now answers this steer, and that answer's result ends the turn.
      absorbHeldResult(context);
      yield* emitSteerStatus(context, steer.messageId, "completed");
    }
    // Claude removed the steer before reading it. Its item stays pending, so the orchestrator
    // sends it as the next turn once this run ends.
    const dropped =
      lifecycle !== null &&
      (lifecycle.state === "cancelled" ||
        lifecycle.state === "discarded" ||
        lifecycle.state === "refused")
        ? context.pendingSteers.get(lifecycle.uuid)
        : undefined;
    if (dropped === undefined || lifecycle === null) return;
    context.pendingSteers.delete(lifecycle.uuid);
    // The follow-up turn sends the same files and notes again.
    if (
      dropped.appContextOffered !== undefined &&
      context.appContextOffered === dropped.appContextOffered
    ) {
      context.appContextOffered = dropped.appContextBefore;
    }
    if (dropped.pdfReservation.delivered && !dropped.pdfReservation.refunded) {
      dropped.pdfReservation.refund();
      yield* ctx.ops.persistAttachmentBudget(context.nativeThreadId);
    }
    if (context.pendingSteers.size === 0 && context.heldResult !== undefined) {
      yield* finalizeActiveTurn({
        context,
        status: "completed",
        completedAt: yield* DateTime.now,
        result: context.heldResult,
      });
    }
  });

  // A result, an exit, a failed steer and a stall can each settle the same turn; the first one does.
  const finalizeActiveTurn: ClaudeOps["finalizeActiveTurn"] = (requested) =>
    Effect.suspend(() => {
      const { context } = requested;
      if (context.finalizing) return Effect.void;
      context.finalizing = true;
      return settleActiveTurn(requested).pipe(
        // An interrupted settlement leaves the turn open, so let the next one finish it.
        Effect.onError(() => Effect.sync(() => (context.finalizing = false))),
      );
    });

  const settleActiveTurn = Effect.fnUntraced(function* (
    requested: Parameters<ClaudeOps["finalizeActiveTurn"]>[0],
  ) {
    // A turn stopped by the retry budget settles as failed with the retry's error.
    const retryBudgetFailure = requested.context.retryBudgetFailure;
    const input =
      requested.status === "interrupted" && retryBudgetFailure !== undefined
        ? { ...requested, status: "failed" as const, failure: retryBudgetFailure }
        : requested;
    input.context.steersClosed = true;
    if (ctx.cell.connectingTurn === input.context) {
      ctx.cell.connectingTurn = undefined;
      yield* ctx.ops.reportStartupPhase(undefined);
    }
    yield* ctx.ops.reasoningDeltas.flushTurn(input.context.nativeTurnId);
    if (input.status === "completed") {
      yield* ctx.ops.assistantDeltas.flushTurn(input.context.nativeTurnId);
    } else {
      yield* ctx.ops.cutOffStreamedText(input.context);
    }
    if (input.status === "completed" && input.context.appContextOffered !== undefined) {
      deliveredAppContext.set(input.context.nativeThreadId, input.context.appContextOffered);
    }
    // Stop can close the SDK stream after Claude read a steer into the conversation but before its
    // result echoes the uuid. A resume keeps that input.
    if (requested.status === "interrupted" && input.context.pendingSteers.size > 0) {
      for (const uuid of yield* ctx.ops.recordedSteersAtStop(input.context.nativeThreadId)) {
        const steer = input.context.pendingSteers.get(uuid);
        if (steer === undefined) continue;
        input.context.pendingSteers.delete(uuid);
        yield* emitSteerStatus(input.context, steer.messageId, "completed");
      }
    }
    // A live Claude still runs a steer queued at a completed result, and Stop drops them unread
    // with a notice below. A steer whose process exited stays pending: nothing can read it now,
    // so the orchestrator sends it as the next turn.
    const droppedSteers = [...input.context.pendingSteers];
    input.context.pendingSteers.clear();
    const currentQuery = yield* Ref.get(queryContext);
    for (const [, { messageId, liveQuery }] of droppedSteers) {
      const exited = liveQuery !== currentQuery || liveQuery.streamEnded;
      if (input.status !== "interrupted" && exited) continue;
      yield* emitSteerStatus(
        input.context,
        messageId,
        input.status === "completed" ? "completed" : "cancelled",
      );
    }
    if (input.context.compaction?.status === "running") {
      const reason = input.result?.subtype === "success" ? input.result.result.trim() : "";
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          ...input.context.compaction,
          status: input.status === "completed" ? "failed" : input.status,
          title:
            input.status === "completed" || input.status === "failed"
              ? "Context compaction failed"
              : "Context compaction stopped",
          ...(reason === "" ? {} : { summary: reason }),
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    input.context.compaction = null;
    if (input.status !== "completed") {
      const liveQuery = yield* Ref.get(queryContext);
      for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
        if (
          subagent.task.workflow === undefined ||
          subagent.task.status !== "running" ||
          subagent.task.runId !== input.context.input.runId
        )
          continue;
        if (liveQuery !== null && !liveQuery.stopping) {
          // An unanswered stop must not delay turn settlement.
          yield* liveQuery.query
            .stopTask(taskId)
            .pipe(Effect.timeout("15 seconds"), Effect.ignore, Effect.forkIn(sessionScope));
        }
        yield* ctx.ops.updateClaudeSubagentNode({
          context: input.context,
          taskId,
          status: input.status === "failed" ? "failed" : "cancelled",
          onlyIfRunningInRun: input.context.input.runId,
        });
      }
    }
    const liveQuery = yield* Ref.get(queryContext);
    // Agents and background tasks outlive a failed turn while the process that ran it stays open.
    const processKeepsTasks =
      input.status === "failed" &&
      liveQuery !== null &&
      !liveQuery.stopping &&
      liveQuery.lastTurn === input.context;
    // Agents do not outlive a stalled turn, whose process Hobotnica is closing, or a replayed
    // failure from a process that has since exited.
    const resultSource = input.result && resultSources.get(input.result);
    const agentsContinue =
      processKeepsTasks &&
      requested.status === "failed" &&
      (resultSource === undefined || resultSource === liveQuery.query);
    const runningChildThreadIds = new Set(
      [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].flatMap((subagent) =>
        subagent.task.status === "running" &&
        (input.status === "completed" ||
          agentsContinue ||
          (liveQuery !== null && subagent.task.runId !== input.context.input.runId)) &&
        liveQuery?.subagentsFromEarlierProcesses.has(subagent) !== true
          ? [subagent.childThreadId]
          : [],
      ),
    );
    const endingSubagentCalls = [...subagentToolCalls.values()].filter(
      (toolCall) => !runningChildThreadIds.has(toolCall.threadId),
    );
    yield* ctx.ops.endToolCalls({
      context: input.context,
      toolCalls: [...input.context.toolCalls.values(), ...endingSubagentCalls],
      status: input.status === "completed" ? "failed" : input.status,
      completedAt: input.completedAt,
    });
    input.context.toolCalls.clear();
    for (const toolCall of endingSubagentCalls) {
      subagentToolCalls.delete(toolCall.nativeItemId);
    }

    const fallbackText = joinFallbackText(
      input.context.assistant.earlierFallbackText,
      input.context.assistant.fallbackText,
    );
    if (input.context.assistant.emittedNativeItemIds.size === 0 && fallbackText.length > 0) {
      const ordinal = yield* ctx.ops.resolveItemOrdinal(
        input.context,
        input.context.assistant.fallbackNativeItemId,
      );
      const artifacts = buildAssistantArtifacts({
        idAllocator,
        turnInput: input.context.input,
        providerTurnId: input.context.providerTurnId,
        nativeItemId: input.context.assistant.fallbackNativeItemId,
        text: fallbackText,
        ordinal,
        startedAt: input.context.startedAt,
        completedAt: input.completedAt,
      });
      yield* Effect.all(
        [
          ctx.ops.emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: artifacts.node,
          }),
          ctx.ops.emitProviderEvent({
            type: "message.updated",
            driver: CLAUDE_PROVIDER,
            message: artifacts.message,
          }),
          ctx.ops.emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          }),
        ],
        { concurrency: 1 },
      );
    }

    const providerRetry = yield* Ref.modify(providerRetries, (current) => {
      const retry = current.get(input.context.providerTurnId);
      if (retry === undefined) {
        return [undefined, current] as const;
      }
      const updated = new Map(current);
      updated.delete(input.context.providerTurnId);
      return [retry, updated] as const;
    });
    if (providerRetry !== undefined) yield* Fiber.interrupt(providerRetry.expiryWatch);
    if (providerRetry !== undefined && input.status !== "failed") {
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: makeProviderRetryTurnItem({
          driver: CLAUDE_PROVIDER,
          threadId: input.context.input.threadId,
          runId: input.context.input.runId,
          nodeId: input.context.input.rootNodeId,
          providerThreadId: input.context.input.providerThread.id,
          providerTurnId: input.context.providerTurnId,
          itemOrdinal: providerRetry.itemOrdinal,
          failure: providerRetry.failure,
          retry: providerRetry.retry,
          status: input.status,
          startedAt: providerRetry.startedAt,
          updatedAt: input.completedAt,
        }),
      });
    }

    if (input.status === "interrupted") {
      for (const [uuid, { text, liveQuery }] of droppedSteers) {
        // Only a CLI proven to echo prompt uuids can leave a steer unconfirmed.
        if (liveQuery.promptEchoMode !== "early" && liveQuery.promptEchoMode !== "result_only") {
          continue;
        }
        yield* emitClaudeNotice(ctx, input.context, {
          nativeItemId: `unread-steer:${uuid}`,
          title: "Steer delivery not confirmed",
          message: `Claude did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${text}"`,
          at: input.completedAt,
        });
      }
    }

    const threadDisposition = input.threadDisposition ?? "reusable";
    const terminalEvent: ProviderAdapter.ProviderAdapterV2Event =
      input.status === "failed"
        ? {
            type: "turn.terminal",
            driver: CLAUDE_PROVIDER,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            runOrdinal: input.context.input.runOrdinal,
            failureItemOrdinal: yield* ctx.ops.resolveItemOrdinal(
              input.context,
              `terminal-failure:${input.context.providerTurnId}`,
            ),
            status: input.status,
            failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
            ...(providerRetry === undefined
              ? {}
              : {
                  retry: providerRetry.retry,
                  retryStartedAt: providerRetry.startedAt,
                }),
            threadDisposition,
            ...(agentsContinue && runningChildThreadIds.size > 0
              ? { childTurnsContinue: true as const }
              : {}),
          }
        : {
            type: "turn.terminal",
            driver: CLAUDE_PROVIDER,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            runOrdinal: input.context.input.runOrdinal,
            status: input.status,
            failure: null,
            threadDisposition,
          };
    yield* Effect.all(
      [
        ctx.ops.emitProviderEvent({
          type: "provider_turn.updated",
          driver: CLAUDE_PROVIDER,
          providerTurn: {
            ...ctx.ops.providerTurnPayload({
              context: input.context,
              status: input.status,
              completedAt: input.completedAt,
            }),
            ...(input.status === "failed" && input.context.quotaPolicyConfirmed === true
              ? { quotaPolicyConfirmed: true as const }
              : {}),
            turnTokenUsage: normalizeClaudeTurnTokenUsage(
              input.result,
              input.context.subagentsByTaskId.size > 0 ||
                input.context.subagentsByToolUseId.size > 0,
              input.status,
              input.context.steeredSegmentUsage,
              {
                rootModels: input.context.rootModels,
                ...(input.result === undefined
                  ? {}
                  : {
                      ledger: addClaudeLedgerUsage(
                        input.context.steeredLedgerUsage,
                        resultLedgerUsage.get(input.result),
                      ),
                    }),
              },
            ),
          },
        }),
        // Emit the roster before root settlement so writeFinalRunEvents preserves it.
        Effect.gen(function* () {
          const nativeThreadId =
            input.context.input.providerThread.nativeThreadRef?.nativeId ?? null;
          const liveQuery = yield* Ref.get(queryContext);
          if (nativeThreadId !== null) {
            if (input.status !== "completed" && !processKeepsTasks) {
              // Stop cancels Claude's wakeup and an exited process loses it; a failed
              // turn on a live process leaves it pending. Process exits null the query first.
              if (input.status !== "failed" || liveQuery === null) {
                scheduledWakeupsByNativeThread.delete(nativeThreadId);
              }
              yield* ctx.ops.clearPendingBackgroundTasksForNativeThread(nativeThreadId);
              yield* ctx.ops.clearNativeThreadTaskIdSet(
                wakeEligibleBackgroundTasksByNativeThread,
                nativeThreadId,
              );
              yield* ctx.ops.clearNativeThreadTaskIdSet(
                opaqueBackgroundTaskReplayTombstonesByNativeThread,
                nativeThreadId,
              );
            }
          }
          const roster =
            nativeThreadId === null
              ? new Map<string, OrchestrationV2PendingBackgroundTask>()
              : ctx.ops.rosterForNativeThread(
                  yield* Ref.get(pendingBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
          const owedWakeTasks =
            nativeThreadId === null
              ? []
              : yield* ctx.ops.owedWakeTasksForNativeThread(nativeThreadId);
          // A stopped turn that wrote to the transcript moved past the pinned head.
          const clearConversationHead =
            (input.status === "completed" || input.context.nativeMessageCursor !== null) &&
            input.context.input.providerThread.nativeConversationHeadRef !== null;
          const goal =
            nativeThreadId === null ? undefined : goalsByNativeThread.get(nativeThreadId);
          const goalChecked = goalCheckedTurns.delete(input.context.providerTurnId);
          const terminalReason = input.result?.terminal_reason;
          if (
            nativeThreadId !== null &&
            goal?.status === "active" &&
            goalChecked &&
            input.status === "completed" &&
            (terminalReason === undefined || terminalReason === "completed") &&
            ![...roster.values()].some(defersClaudeGoalCheck) &&
            !(
              liveQuery?.nativeThreadId === nativeThreadId &&
              (yield* ctx.ops.liveProcessRunsBackgroundWork(liveQuery, { forGoalCheck: true }))
            )
          ) {
            goalsByNativeThread.set(nativeThreadId, {
              objective: goal.objective,
              status: "complete",
              ...(goal.checks === undefined ? {} : { checks: goal.checks }),
            });
          }
          const providerThread: OrchestrationV2ProviderThread = {
            ...input.context.input.providerThread,
            providerSessionId: session.id,
            ...(clearConversationHead ? { nativeConversationHeadRef: null } : {}),
            ...(nativeThreadId !== null && goalsByNativeThread.has(nativeThreadId)
              ? { goal: goalsByNativeThread.get(nativeThreadId) ?? null }
              : {}),
            firstRunOrdinal:
              input.context.input.providerThread.firstRunOrdinal ?? input.context.input.runOrdinal,
            lastRunOrdinal: input.context.input.runOrdinal,
            pendingBackgroundTasks: [
              ...(yield* ctx.ops.publishedPendingBackgroundTasks(nativeThreadId, roster)),
              ...owedWakeTasks,
            ],
            status: input.status === "completed" ? "active" : "idle",
            updatedAt: input.completedAt,
          };
          yield* ctx.ops.rememberProviderThread(providerThread);
          yield* ctx.ops.emitProviderEvent({
            type: "provider_thread.updated" as const,
            driver: CLAUDE_PROVIDER,
            providerThread,
            pendingBackgroundWork: owedWakeTasks.length > 0,
          });
        }),
        ctx.ops.emitProviderEvent(terminalEvent),
      ],
      { concurrency: 1 },
    );
    yield* Ref.update(activeTurn, (current) =>
      current?.providerTurnId === input.context.providerTurnId ? null : current,
    );
    yield* ctx.ops.clearUnansweredRequestWatch(input.context);
    if (input.status === "completed" || agentsContinue) {
      settledTurnByNativeThread.set(input.context.nativeThreadId, input.context);
    } else {
      settledTurnByNativeThread.delete(input.context.nativeThreadId);
    }
    // A held result keeps the turn open, and Claude can still abort it for the next steer.
    yield* Ref.update(steeredTurns, (current) => {
      const next = new Set(current);
      next.delete(input.context.providerTurnId);
      return next;
    });
    yield* Ref.update(interruptedTurns, (current) => {
      const next = new Set(current);
      next.delete(input.context.providerTurnId);
      return next;
    });
  });

  const emitAssistantTextArtifacts = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly text: string;
  }) {
    if (input.context.assistant.emittedNativeItemIds.has(input.nativeItemId)) {
      return undefined;
    }
    input.context.assistant.emittedNativeItemIds.add(input.nativeItemId);
    const now = yield* DateTime.now;
    yield* ctx.ops.publishAssistantArtifacts({
      ...input,
      status: "completed",
      startedAt: now,
      completedAt: now,
    });
    return now;
  });

  const endSubagentsOfClosedQuery = Effect.fnUntraced(function* (input: {
    readonly closedQuery: ClaudeLiveQueryContext;
    readonly context: ActiveClaudeTurnContext;
    readonly subagents: Iterable<readonly [string, ActiveClaudeSubagent]>;
    readonly buffered: ReadonlyArray<SDKMessage> | undefined;
    readonly interrupted: boolean;
  }) {
    for (const [taskId, subagent] of input.subagents) {
      if (
        subagent.task.status !== "running" ||
        input.closedQuery.subagentsFromEarlierProcesses.has(subagent)
      )
        continue;
      const latestLifecycle = input.buffered?.findLast(
        (
          message,
        ): message is Extract<
          SDKMessage,
          { readonly subtype: "task_started" | "task_notification" }
        > =>
          message.type === "system" &&
          (message.subtype === "task_started" || message.subtype === "task_notification") &&
          message.task_id === taskId,
      );
      const completion =
        latestLifecycle?.subtype === "task_notification" ? latestLifecycle : undefined;
      yield* ctx.ops.updateClaudeSubagentNode({
        context: input.context,
        taskId,
        status: completion
          ? ctx.ops.claudeTaskOutcome(completion.status)
          : input.interrupted
            ? "cancelled"
            : "failed",
        ...(completion === undefined
          ? {}
          : { workflowFrame: completion, result: completion.summary }),
        processExited: true,
        onlyIfRunningInRun: subagent.task.runId,
      });
    }
  });

  // The stream can end after a fork's notification but before the frames that release it. The
  // outcome is known, so settle it here instead of reporting the exit as the fork's failure.
  const settleForkedSkillsOfClosedQuery = Effect.fnUntraced(function* (
    closedQuery: ClaudeLiveQueryContext,
    context: ActiveClaudeTurnContext,
    owns: (subagent: ActiveClaudeSubagent) => boolean,
  ) {
    const { toolUseIdsByTaskId, heldNotifications, transcripts } = closedQuery.forkedSkills;
    const held = [...heldNotifications.values()];
    const followers = [...transcripts.values()].map((transcript) => transcript.fiber);
    heldNotifications.clear();
    transcripts.clear();
    toolUseIdsByTaskId.clear();
    // A read that cannot be interrupted must not hold up the exit.
    yield* Effect.forkDetach(Fiber.interruptAll(followers)).pipe(
      Effect.flatMap(Fiber.await),
      Effect.timeoutOption("500 millis"),
    );
    for (const notification of held) {
      const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(notification.task_id);
      if (subagent === undefined || !owns(subagent)) continue;
      yield* ctx.ops.updateClaudeSubagentNode({
        context,
        taskId: notification.task_id,
        ...(notification.tool_use_id === undefined ? {} : { toolUseId: notification.tool_use_id }),
        workflowFrame: notification,
        nativeOutcome: notification,
        // A forked skill's summary is only its name; its last reply is the report.
        ...(subagent.lastAssistantText === null ? {} : { result: subagent.lastAssistantText }),
        status: ctx.ops.claudeTaskOutcome(notification.status),
        processExited: true,
        onlyIfRunningInRun: subagent.task.runId,
      });
    }
  });

  // A query opened while this one was closing inherited the subagents it ran, so
  // nothing else ends them. Leave the live query's own turn, roster and subagents alone.
  const endSubagentsOfReplacedQuery = Effect.fnUntraced(function* (
    closedQuery: ClaudeLiveQueryContext,
  ) {
    const context = closedQuery.lastTurn;
    if (context === null) return;
    yield* settleForkedSkillsOfClosedQuery(closedQuery, context, (subagent) =>
      closedQuery.handedOffSubagents.has(subagent),
    );
    yield* endSubagentsOfClosedQuery({
      closedQuery,
      context,
      subagents: [...(yield* Ref.get(sessionSubagentsByTaskId))].filter(([, subagent]) =>
        closedQuery.handedOffSubagents.has(subagent),
      ),
      buffered: (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages,
      interrupted:
        closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId),
    });
  });

  const finalizeActiveTurnAfterQueryExit = Effect.fnUntraced(function* (
    closedQuery: ClaudeLiveQueryContext,
    cause?: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
  ) {
    const current = yield* Ref.get(activeTurn);
    // A replacement query can reuse the native thread id; only this query's turn is ours.
    const context = closedQuery.lastTurn;
    if (context === null) return;
    const interrupted =
      closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
    // Finalization can yield to a replacement process; capture ownership and outcomes first.
    const subagents = yield* Ref.get(sessionSubagentsByTaskId);
    const buffered = (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages;
    yield* settleForkedSkillsOfClosedQuery(
      closedQuery,
      context,
      (subagent) => !closedQuery.subagentsFromEarlierProcesses.has(subagent),
    );
    // A settlement already under way owns the terminal, but not this process's background work.
    if (current === context && context.finalizing !== true) {
      // Settling the turn clears the roster this reads.
      const lostTasks = interrupted
        ? []
        : yield* ctx.ops.unreportedBackgroundTasks(closedQuery.nativeThreadId);
      yield* finalizeActiveTurn({
        context,
        status: interrupted ? "interrupted" : "failed",
        completedAt: yield* DateTime.now,
        ...(interrupted
          ? {}
          : {
              failure: makeProviderFailure({
                cause: cause === undefined ? undefined : Cause.squash(cause),
                ...(cause === undefined ? {} : claudeProcessExitFailure(cause)),
                class: "transport_error",
              }),
            }),
      });
      yield* ctx.ops.emitLostBackgroundWork(closedQuery.nativeThreadId, lostTasks);
    } else {
      yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(closedQuery.nativeThreadId, {
        exitedUnexpectedly: !interrupted,
      });
    }
    // Preserve buffered outcomes before Stop clears the wake buffer.
    yield* endSubagentsOfClosedQuery({
      closedQuery,
      context,
      subagents,
      buffered,
      interrupted,
    });
    yield* Ref.update(interruptedTurns, (current) => {
      const next = new Set(current);
      next.delete(context.providerTurnId);
      return next;
    });
    if (cause !== undefined) {
      yield* Effect.logWarning("orchestration-v2.claude-query-stream-failed", {
        providerSessionId: input.providerSessionId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        cause,
      });
    }
  });

  return {
    emitSteerStatus,
    absorbHeldResult,
    markSteersAccepted,
    finalizeActiveTurn,
    emitAssistantTextArtifacts,
    endSubagentsOfReplacedQuery,
    finalizeActiveTurnAfterQueryExit,
  } satisfies Pick<
    ClaudeOps,
    | "emitSteerStatus"
    | "absorbHeldResult"
    | "markSteersAccepted"
    | "finalizeActiveTurn"
    | "emitAssistantTextArtifacts"
    | "endSubagentsOfReplacedQuery"
    | "finalizeActiveTurnAfterQueryExit"
  >;
}
