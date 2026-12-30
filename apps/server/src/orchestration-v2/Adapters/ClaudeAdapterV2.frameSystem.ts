import { emitClaudeNotice } from "./ClaudeAdapterV2.notice.ts";
import type {
  ActiveClaudeTurnContext,
  ActiveClaudeProviderRetry,
  ClaudeLiveQueryContext,
} from "./ClaudeAdapterV2.types.ts";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type {
  SDKMessage,
  SDKRateLimitEvent,
  SDKStatusMessage,
  SDKCompactBoundaryMessage,
  SDKInformationalMessage,
  SDKModelRefusalFallbackMessage,
  SDKAPIRetryMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import { claudePromptLifecycle } from "./ClaudeAdapterV2.turn.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import { claudeRateLimitEventToUpdate } from "../../provider/claudeUsageLimits.ts";
import * as DateTime from "effect/DateTime";
import {
  claudeUsageLimitResetAt,
  describeClaudeUsageLimit,
  providerFailureFromApiRetry,
} from "./ClaudeAdapterV2.failures.ts";
import {
  PROVIDER_RETRY_BUDGET_MS,
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@hobotnica/provider-core/server/failure";
import * as Fiber from "effect/Fiber";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type { OrchestrationV2TurnItem, OrchestrationV2ProviderRetry } from "@hobotnica/contracts";

export function makeClaudeSystemFrames(ctx: ClaudeSessionContext) {
  const { adapterOptions, idAllocator } = ctx.adapter;
  const {
    activeTurn,
    requestedQueries,
    sessionScope,
    interruptedTurns,
    pdfBudgets,
    deliveredAppContext,
    providerRetries,
    appliedSessionTitles,
  } = ctx.state;

  const handleRateLimitEvent = Effect.fnUntraced(function* (
    liveQuery: ClaudeLiveQueryContext,
    message: SDKRateLimitEvent,
  ) {
    const rateLimitInfo = message.rate_limit_info;
    if (!rateLimitInfo) return;
    const names = adapterOptions.scopedLimitNames
      ? yield* Ref.get(adapterOptions.scopedLimitNames)
      : { overageIncluded: undefined };
    const update = claudeRateLimitEventToUpdate(rateLimitInfo, names);
    const now = yield* DateTime.now;
    if (update && adapterOptions.onUsageLimits) {
      yield* adapterOptions.onUsageLimits({
        ...update,
        checkedAt: DateTime.formatIso(now),
      });
    }
    const context = yield* Ref.get(activeTurn);
    if (context === null) {
      yield* ctx.ops.bufferWakeMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
      });
      return;
    }
    const overageAllowed =
      rateLimitInfo.overageStatus === "allowed" ||
      rateLimitInfo.overageStatus === "allowed_warning" ||
      rateLimitInfo.isUsingOverage === true ||
      rateLimitInfo.overageInUse === true;
    const blocked = rateLimitInfo.status === "rejected" && !overageAllowed;
    const limitType = rateLimitInfo.rateLimitType ?? "unknown";
    if (blocked) {
      context.rejectedRateLimitTypes.add(limitType);
      context.rateLimitResetTimes.set(limitType, claudeUsageLimitResetAt(rateLimitInfo.resetsAt));
    } else if (
      rateLimitInfo.status === "allowed" ||
      rateLimitInfo.status === "allowed_warning" ||
      overageAllowed
    ) {
      context.rejectedRateLimitTypes.delete(limitType);
      context.rateLimitResetTimes.delete(limitType);
    }
    if (blocked) {
      const limitKey = `${limitType}:${rateLimitInfo.resetsAt ?? "unknown"}`;
      if (!context.announcedUsageLimits.has(limitKey)) {
        context.announcedUsageLimits.add(limitKey);
        yield* emitClaudeNotice(ctx, context, {
          nativeItemId: `usage-limit:${context.providerTurnId}:${limitKey}`,
          title: describeClaudeUsageLimit(rateLimitInfo, DateTime.toEpochMillis(now), names),
          at: now,
        });
      }
    }
  });

  // Restarts the silent-request watch on each request and clears it once the root turn answers.
  const trackUnansweredRequest = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    message: SDKMessage,
  ) {
    const lifecycle = claudePromptLifecycle(message);
    if (
      (message.type === "system" &&
        message.subtype === "status" &&
        message.status === "requesting") ||
      (lifecycle?.state === "started" && lifecycle.uuid === context.promptUuid)
    ) {
      if (
        message.type === "system" &&
        message.subtype === "status" &&
        !requestedQueries.has(liveQuery.query)
      ) {
        requestedQueries.add(liveQuery.query);
        ctx.cell.connectingTurn = context;
        yield* ctx.ops.reportStartupPhase("connecting");
      }
      const since = yield* DateTime.now;
      context.unansweredRequestSince = since;
      const previousWatch = context.unansweredRequestWatch;
      // Only the wait is interruptible: a fired failure runs on its own fiber.
      context.unansweredRequestWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
        Effect.andThen(
          ctx.ops.failUnansweredRequest(context, since).pipe(Effect.forkIn(sessionScope)),
        ),
        Effect.forkIn(sessionScope),
      );
      if (previousWatch !== undefined) yield* Fiber.interrupt(previousWatch);
      // A turn that settled meanwhile already cleared its watch, so drop the new one too.
      if ((yield* Ref.get(activeTurn)) !== context) {
        yield* ctx.ops.clearUnansweredRequestWatch(context);
      }
    } else if (
      // Background tasks from earlier turns keep streaming while the root request hangs.
      // Only the root starts depth-1 tasks, so such a start (a forked skill) is this turn's.
      Reflect.get(message, "parent_tool_use_id") == null &&
      !(
        message.type === "system" &&
        message.subtype.startsWith("task_") &&
        !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
      )
    ) {
      context.unansweredRequestSince = undefined;
      yield* ctx.ops.clearUnansweredRequestWatch(context);
      if (ctx.cell.connectingTurn === context) {
        ctx.cell.connectingTurn = undefined;
        yield* ctx.ops.reportStartupPhase(undefined);
      }
    }
  });

  const failPaneFocusRequest = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    focusedPlugin: string,
  ) {
    yield* Effect.logWarning("orchestration-v2.claude-mod-pane-focus-unsupported", {
      providerTurnId: context.providerTurnId,
      plugin: focusedPlugin,
    });
    liveQuery.stopping = true;
    yield* ctx.ops.finalizeActiveTurn({
      context,
      status: "failed",
      completedAt: yield* DateTime.now,
      failure: makeProviderFailure({
        class: "provider_error",
        code: "claude_mod_ui_unsupported",
        message: `The Claude Code mod "${focusedPlugin}" is waiting for input in its terminal pane, which Hobotnica cannot show. Disable the mod for sessions run from Hobotnica, or run the task in the Claude Code terminal.`,
      }),
    });
    // Closing ends the CLI process and abandons the held tool call
    // without answering it. Not interrupt: the held CLI may never ack it.
    yield* liveQuery.query.close.pipe(Effect.ignore);
  });

  const settleCompactionStatus = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKStatusMessage,
  ) {
    // The CLI reports a compaction it aborted for our interrupt as failed.
    const failed =
      message.compact_result === "failed" &&
      !(yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
    if (message.compact_result !== undefined) {
      context.compactionFailure = failed ? { message: message.compact_error } : null;
    }
    if (context.compaction?.status === "running") {
      const now = yield* DateTime.now;
      context.compaction = {
        ...context.compaction,
        status:
          message.compact_result === "success" ? "completed" : failed ? "failed" : "interrupted",
        title:
          message.compact_result === "success"
            ? "Context compacted"
            : failed
              ? "Context compaction failed"
              : "Context compaction stopped",
        ...(failed && message.compact_error ? { summary: message.compact_error } : {}),
        completedAt: now,
        updatedAt: now,
      };
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: context.compaction,
      });
      if (message.compact_result !== "success") {
        context.compaction = null;
        const budget = pdfBudgets.get(context.nativeThreadId);
        if (budget !== undefined) budget.compacting = null;
      }
    }
  });

  const resetConversation = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
    deliveredAppContext.set(context.nativeThreadId, new Map());
    context.appContextOffered = undefined;
    if (context.streamUsage !== null) context.streamUsage.usage = null;
    context.compactionTokens = 0;
    yield* ctx.ops.emitContextUsage(context, 0);
  });

  const handleCompaction = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKCompactBoundaryMessage | SDKStatusMessage,
  ) {
    if (message.subtype === "status" && context.compaction?.status === "running") return;
    const now = yield* DateTime.now;
    const nativeItemId = message.uuid;
    const compaction =
      (message.subtype === "compact_boundary" ? context.compaction : null) ??
      ({
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: CLAUDE_PROVIDER,
          nativeItemId,
        }),
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, nativeItemId),
        parentItemId: null,
        ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
        type: "compaction",
        driver: CLAUDE_PROVIDER,
        status: "running",
        title: "Compacting context",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      } satisfies OrchestrationV2TurnItem);
    if (message.subtype === "status") {
      const budget = pdfBudgets.get(context.nativeThreadId);
      // Offers made while compaction runs are outside the history it
      // removes. Pending reservations must survive its boundary too.
      if (budget !== undefined) budget.compacting = { ...budget.committed };
      context.compaction = compaction;
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: compaction,
      });
      return;
    }
    const budget = pdfBudgets.get(context.nativeThreadId);
    if (budget !== undefined) {
      // Aggregate persisted usage cannot identify attachments in a
      // preserved segment. Retain it conservatively on partial compacts.
      if (
        message.compact_metadata.preserved_segment === undefined &&
        message.compact_metadata.preserved_messages === undefined
      ) {
        const compacted = budget.compacting ?? { ...budget.committed };
        budget.committed.pages -= compacted.pages;
        budget.committed.bytes -= compacted.bytes;
      }
      budget.compacting = null;
      yield* ctx.ops.persistAttachmentBudget(context.nativeThreadId);
    }
    deliveredAppContext.set(context.nativeThreadId, new Map());
    context.appContextOffered = undefined;
    if (context.streamUsage !== null) context.streamUsage.usage = null;
    const postTokens = message.compact_metadata.post_tokens;
    const afterTokenCount =
      typeof postTokens === "number" && Number.isFinite(postTokens) && postTokens > 0
        ? Math.round(postTokens)
        : undefined;
    context.compactionTokens = afterTokenCount;
    if (afterTokenCount !== undefined) yield* ctx.ops.emitContextUsage(context, afterTokenCount);
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: {
        ...compaction,
        status: "completed",
        title: "Context compacted",
        completedAt: compaction.completedAt ?? now,
        updatedAt: now,
        ...(message.compact_metadata.pre_tokens === undefined
          ? {}
          : { beforeTokenCount: message.compact_metadata.pre_tokens }),
        ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
      },
    });
    context.compaction = null;
  });

  const handleNotice = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKInformationalMessage | SDKModelRefusalFallbackMessage,
  ) {
    context.assistant.noticeTexts.add(message.content);
    // A Stop hook's systemMessage arrives as a passive notice after every turn.
    // Warnings and notices that prevent continuation explain a blocked turn.
    if (
      message.subtype === "informational" &&
      message.level === "notice" &&
      message.content.startsWith("Stop says: ") &&
      message.prevent_continuation !== true
    ) {
      return;
    }
    yield* emitClaudeNotice(ctx, context, {
      nativeItemId: message.uuid,
      strength: "strong",
      title: message.content,
      at: yield* DateTime.now,
    });
  });

  const handleApiRetry = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKAPIRetryMessage,
  ) {
    const updatedAt = yield* DateTime.now;
    const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
    const retry: OrchestrationV2ProviderRetry = {
      attempt: Math.max(1, Math.trunc(message.attempt)),
      maxAttempts: Math.max(1, Math.trunc(message.max_retries)),
      retryDelayMs: Math.max(0, Math.trunc(message.retry_delay_ms)),
    };
    const failure = providerFailureFromApiRetry(message);
    const itemOrdinal =
      previous?.itemOrdinal ??
      (yield* ctx.ops.resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`));
    // Only the wait is interruptible: a fired failure runs on its own fiber.
    const expiryWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
      Effect.andThen(
        ctx.ops.failExpiredProviderRetry(context, updatedAt).pipe(Effect.forkIn(sessionScope)),
      ),
      Effect.forkIn(sessionScope),
    );
    if (previous !== undefined) yield* Fiber.interrupt(previous.expiryWatch);
    const state: ActiveClaudeProviderRetry = {
      retry,
      failure,
      startedAt: previous?.startedAt ?? updatedAt,
      lastAttemptAt: updatedAt,
      expiryWatch,
      itemOrdinal,
    };
    yield* Ref.update(providerRetries, (current) => {
      const updated = new Map(current);
      updated.set(context.providerTurnId, state);
      return updated;
    });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: makeProviderRetryTurnItem({
        driver: CLAUDE_PROVIDER,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        itemOrdinal,
        failure,
        retry,
        status: "running",
        startedAt: state.startedAt,
        updatedAt,
      }),
    });
  });

  const adoptRenamedTitle = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    title: string,
  ) {
    context.nativeSessionTitle = null;
    // The native session already has this title; the next turn must not send it back.
    appliedSessionTitles.set(liveQuery.nativeThreadId, title);
    if (title !== context.input.appThread.title) {
      yield* ctx.ops.emitProviderEvent({
        type: "app_thread.created",
        driver: CLAUDE_PROVIDER,
        appThread: { ...context.input.appThread, title },
      });
    }
  });

  return {
    handleRateLimitEvent,
    trackUnansweredRequest,
    failPaneFocusRequest,
    settleCompactionStatus,
    resetConversation,
    handleCompaction,
    handleNotice,
    handleApiRetry,
    adoptRenamedTitle,
  };
}
