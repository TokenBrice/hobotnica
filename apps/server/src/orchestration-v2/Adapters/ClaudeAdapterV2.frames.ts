import type {
  ClaudeMessageUsage,
  ActiveClaudeTurnContext,
  ActiveClaudeProviderRetry,
} from "./ClaudeAdapterV2.types.ts";
import {
  optionalClaudeUsageTokenCount,
  claudeMessageInputTokens,
  terminalStatusFromResult,
  providerFailureFromResult,
} from "./claudeTurnResult.ts";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type { ClaudeAgentSdkQuerySession } from "./claudeQueryRunner.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import {
  isClaudeProviderContinuationTurn,
  claudePromptLifecycle,
  claudeWritesUpdatesAsThinking,
  normalizeClaudeSessionTitle,
  assistantTextFromSdkMessage,
  isClaudeGoalAcknowledgement,
  normalizeClaudeResultText,
  isClaudeTaskNotificationOriginResult,
  resultTextFromSdkMessage,
  isClaudeActiveSteeringAbortResult,
  claudeEchoedPromptUuids,
  isClaudePromptEchoGatedFrame,
  claudeFrameToolUseIds,
  isClaudeResultForOtherTurn,
} from "./ClaudeAdapterV2.turn.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import {
  isClaudeNonSubagentTask,
  isClaudeLocalCommandEcho,
  isClaudeBackgroundTasksChangedMessage,
  claudeTaskTypeFromSdkMessage,
  claudeForkedSkillToolUseId,
  isClaudeRootTurnFrame,
} from "./ClaudeAdapterV2.background.ts";
import { claudeRateLimitEventToUpdate } from "../../provider/claudeUsageLimits.ts";
import * as DateTime from "effect/DateTime";
import {
  claudeUsageLimitResetAt,
  describeClaudeUsageLimit,
  isClaudeBlockedAssistantRateLimit,
  providerFailureFromApiRetry,
  claudeRewrittenVersion,
} from "./ClaudeAdapterV2.failures.ts";
import {
  PROVIDER_RETRY_BUDGET_MS,
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@hobotnica/provider-core/server/failure";
import * as Fiber from "effect/Fiber";
import {
  claudeFocusRequestedPanePlugin,
  claudeTodoSteps,
  CLAUDE_TASK_TOOL_NAMES,
  claudeTaskField,
  readClaudeTaskList,
  applyClaudeTaskTool,
  claudeTaskSteps,
} from "./ClaudeAdapterV2.tasks.ts";
import { resolveClaudeReportedModelSlug } from "../../provider/ClaudeModelCatalog.ts";
import { claudeSignedOutMessage } from "../../provider/Drivers/ClaudeHome.ts";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type { OrchestrationV2TurnItem, OrchestrationV2ProviderRetry } from "@hobotnica/contracts";
import {
  canonicalClaudeSubagentModel,
  rememberPendingClaudeSubagentLaunch,
  PENDING_CLAUDE_SUBAGENT_FRAME_CAP,
  PENDING_CLAUDE_SUBAGENT_CAP,
  rememberClaudeSubagentLaunch,
} from "./ClaudeAdapterV2.subagent.ts";
import {
  parentToolUseIdFromSdkMessage,
  claudeNativeToolInputFromUnknown,
  claudeNativeToolOutputValue,
  claudeToolResultSettlesSubagent,
  claudeSubagentResultText,
  isClaudeToolResultError,
  toolNameFromClaudeToolResult,
  EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
  claudeToolNonExecutionKind,
  claudeNativeToolInputValue,
} from "./ClaudeAdapterV2.tools.ts";
import * as Deferred from "effect/Deferred";
import { tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  hasClaudeWorkflowSnapshot,
  parseClaudeWorkflowRunHandles,
} from "./claudeWorkflowProgress.ts";
import { text, field } from "../unknownField.ts";
import {
  claudeToolPresentationsFromAssistantMessage,
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultEntriesFromMessage,
} from "./claudeToolProjection.ts";
import { mcpToolPresentation } from "@hobotnica/provider-core/server/mcpToolPresentation";
import { withoutForgedMcpApp } from "./ClaudeAdapterV2.mcp.ts";
import { isCompactionCommandMessage } from "@hobotnica/contracts";
import { addClaudeLedgerUsage } from "../../provider/ClaudeTurnTokenUsage.ts";
import {
  customClaudeApiEndpointHost,
  readClaudeSettingsEnv,
} from "../../provider/Drivers/ClaudeSkills.ts";

// message_delta usage is per-message cumulative; null or absent fields retain message_start values and zeros replace them.
function mergeClaudeStreamUsage(
  current: ClaudeMessageUsage,
  delta: ClaudeMessageUsage,
): ClaudeMessageUsage {
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens:
      optionalClaudeUsageTokenCount(delta.input_tokens) ??
      optionalClaudeUsageTokenCount(current.input_tokens) ??
      0,
    cache_creation_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_creation_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_creation_input_tokens) ??
      null,
    cache_read_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_read_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_read_input_tokens) ??
      null,
    output_tokens:
      optionalClaudeUsageTokenCount(delta.output_tokens) ??
      optionalClaudeUsageTokenCount(current.output_tokens) ??
      0,
  };
}

export function makeClaudeFrames(ctx: ClaudeSessionContext) {
  const { adapterOptions, idAllocator, path, fileSystem } = ctx.adapter;
  const {
    queryContext,
    settledTurnByNativeThread,
    activeTurn,
    nestedSubagentTaskIds,
    sessionSubagentsByTaskId,
    wakeBuffers,
    subagentStopOutcomes,
    requestedQueries,
    sessionScope,
    interruptedTurns,
    pdfBudgets,
    deliveredAppContext,
    providerRetries,
    pendingSubagentLaunchesByToolUseId,
    pendingSubagentFramesByToolUseId,
    taskOutputTails,
    backgroundedSubagentTaskIds,
    forkedSkillToolUseIdsByTaskId,
    sessionSubagentTaskIdsByToolUseId,
    forkedSkillTranscripts,
    appliedSessionTitles,
    appliedSubagentOutcomes,
    heldProposedPlansByToolUseId,
    taskListsByNativeThread,
    resultsReportingNewContextWindow,
    steeredTurns,
    resultLedgerUsage,
    bufferedResultArrivals,
    heldForkedSkillNotifications,
  } = ctx.state;

  const handleSdkMessageFrame = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
    readonly replayed?: boolean;
  }) {
    const liveQuery = yield* Ref.get(queryContext);
    if (liveQuery?.query !== input.query) {
      return;
    }

    const message = input.message;
    if (message.type === "prompt_suggestion") {
      // Arrives after `result`; offer it only while the completed turn is still the latest.
      // A continuation can settle from buffered frames first, so its suggestion may be a user turn's.
      const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
      const text = message.suggestion.trim();
      if (
        settled !== undefined &&
        !isClaudeProviderContinuationTurn(settled.input) &&
        text.length > 0 &&
        (yield* Ref.get(activeTurn)) === null
      ) {
        yield* ctx.ops.emitProviderEvent({
          type: "prompt_suggestion.updated",
          driver: CLAUDE_PROVIDER,
          threadId: settled.input.threadId,
          runId: settled.input.runId,
          text,
        });
      }
      return;
    }
    // Track before routing: idle-wake Monitors report tasks before replaying their tool calls.
    yield* ctx.ops.trackClaudeMonitorCalls(message);
    yield* ctx.ops.trackClaudeScheduledWakeup(liveQuery.nativeThreadId, message);
    // Update before routing because the idle wake gate reads this.
    if (
      message.type === "system" &&
      message.subtype === "task_started" &&
      !isClaudeNonSubagentTask(message) &&
      (message.spawn_depth ?? 1) > 1
    ) {
      yield* Ref.update(nestedSubagentTaskIds, (current) =>
        current.has(message.task_id) ? current : new Set(current).add(message.task_id),
      );
    }
    if (message.type === "rate_limit_event") {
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
          const nativeItemId = `usage-limit:${context.providerTurnId}:${limitKey}`;
          const notice = describeClaudeUsageLimit(
            rateLimitInfo,
            DateTime.toEpochMillis(now),
            names,
          );
          yield* ctx.ops.emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
              type: "system_notice",
              status: "completed",
              title: notice,
              message: notice,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        }
      }
      return;
    }
    const context =
      (yield* Ref.get(activeTurn)) ??
      (yield* ctx.ops.settledTurnForSubagentFrame(liveQuery.nativeThreadId, message));
    if (context === null) {
      if (isClaudeLocalCommandEcho(message)) {
        return;
      }
      yield* ctx.ops.applyWorkflowProgressWithoutTurn(message);
      // Buffer wake evidence before clearing the task from the roster.
      if (message.type === "system" && message.subtype === "task_notification") {
        yield* ctx.ops.bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
        yield* ctx.ops.applyBackgroundTaskRosterMessage({
          nativeThreadId: liveQuery.nativeThreadId,
          message,
          activeContext: null,
        });
        const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
        const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
        const hasBufferedStart =
          (yield* Ref.get(wakeBuffers))
            .get(liveQuery.nativeThreadId)
            ?.messages.some(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                entry.task_id === message.task_id,
            ) ?? false;
        const canApplyOutcome =
          subagentStopOutcomes.has(message.task_id) ||
          (!hasBufferedStart && registered?.task.workflow === undefined);
        if (registered !== undefined && settled !== undefined && canApplyOutcome) {
          yield* ctx.ops.discardBufferedSubagentStarts(
            liveQuery.nativeThreadId,
            message.task_id,
            message,
          );
          yield* ctx.ops.updateClaudeSubagentNode({
            context: settled,
            taskId: message.task_id,
            ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
            workflowFrame: message,
            nativeOutcome: message,
            result: message.summary,
            status: ctx.ops.claudeTaskOutcome(message.status),
            onlyIfRunningInRun: registered.task.runId,
          });
        }
      } else {
        yield* ctx.ops.applyBackgroundTaskRosterMessage({
          nativeThreadId: liveQuery.nativeThreadId,
          message,
          activeContext: null,
        });
        yield* ctx.ops.bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
      }
      return;
    }
    if (context === (yield* Ref.get(activeTurn))) {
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
          !requestedQueries.has(input.query)
        ) {
          requestedQueries.add(input.query);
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
    }
    const focusedPlugin = claudeFocusRequestedPanePlugin(message);
    if (focusedPlugin !== null && context === (yield* Ref.get(activeTurn))) {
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
      return;
    }
    yield* ctx.ops.trackClaudeGoal({ nativeThreadId: liveQuery.nativeThreadId, context, message });

    if (message.type === "stream_event" && !message.parent_tool_use_id) {
      const event = message.event;
      const reasoning = context.reasoning;
      if (event.type === "message_start") {
        reasoning.messageId = event.message.id;
        reasoning.streamBlocks.clear();
        context.assistant.streamBlocks.clear();
        const usage: ClaudeMessageUsage = event.message.usage ?? {};
        context.streamUsage = { messageId: event.message.id, usage };
        yield* ctx.ops.emitContextUsage(context, usage, true);
      } else if (event.type === "message_delta") {
        const usage: typeof event.usage | null | undefined = event.usage;
        const stream = context.streamUsage;
        if (stream?.usage && usage != null) {
          stream.usage = mergeClaudeStreamUsage(stream.usage, usage);
          yield* ctx.ops.emitContextUsage(context, stream.usage);
        }
      } else if (
        event.type === "content_block_start" &&
        event.content_block.type === "thinking" &&
        reasoning.messageId !== null
      ) {
        const index = reasoning.nextBlockIndex.get(reasoning.messageId) ?? 0;
        reasoning.nextBlockIndex.set(reasoning.messageId, index + 1);
        const itemId = `${reasoning.messageId}:thinking:${index}`;
        reasoning.streamBlocks.set(event.index, itemId);
        yield* ctx.ops.ensureReasoningBlock(context, itemId);
        yield* ctx.ops.reasoningDeltas.append({
          turnId: context.nativeTurnId,
          itemId,
          delta: event.content_block.thinking,
        });
      } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta") {
        const itemId = reasoning.streamBlocks.get(event.index);
        if (itemId !== undefined) {
          yield* ctx.ops.reasoningDeltas.append({
            turnId: context.nativeTurnId,
            itemId,
            delta: event.delta.thinking,
          });
        }
      } else if (
        event.type === "content_block_start" &&
        event.content_block.type === "text" &&
        reasoning.messageId !== null
      ) {
        const assistant = context.assistant;
        const index = assistant.nextBlockIndex.get(reasoning.messageId) ?? 0;
        assistant.nextBlockIndex.set(reasoning.messageId, index + 1);
        const itemId = `${reasoning.messageId}:text:${index}`;
        assistant.streamBlocks.set(event.index, itemId);
        assistant.lastReply = null;
        assistant.streamItems.set(itemId, {
          startedAt: yield* DateTime.now,
          status: "completed",
          text: null,
        });
        yield* ctx.ops.resolveItemOrdinal(context, itemId);
        yield* ctx.ops.assistantDeltas.append({
          turnId: context.nativeTurnId,
          itemId,
          delta: event.content_block.text,
        });
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        const itemId = context.assistant.streamBlocks.get(event.index);
        if (itemId !== undefined) {
          yield* ctx.ops.assistantDeltas.append({
            turnId: context.nativeTurnId,
            itemId,
            delta: event.delta.text,
          });
        }
      } else if (event.type === "content_block_stop") {
        const itemId = reasoning.streamBlocks.get(event.index);
        if (itemId !== undefined) {
          yield* ctx.ops.reasoningDeltas.complete({
            turnId: context.nativeTurnId,
            itemId,
            emitEmpty: false,
          });
          reasoning.streamBlocks.delete(event.index);
        }
        const textItemId = context.assistant.streamBlocks.get(event.index);
        const textItem =
          textItemId === undefined ? undefined : context.assistant.streamItems.get(textItemId);
        if (textItemId !== undefined && textItem !== undefined) {
          textItem.text = yield* ctx.ops.assistantDeltas.complete({
            turnId: context.nativeTurnId,
            itemId: textItemId,
            emitEmpty: false,
          });
          context.assistant.streamBlocks.delete(event.index);
        }
      }
      return;
    }
    // Snapshot text the stream did not deliver, once any of it streamed.
    const unstreamedSnapshotText: Array<string> = [];
    let streamedSnapshotReply: NonNullable<
      ActiveClaudeTurnContext["assistant"]["lastReply"]
    > | null = null;
    if (
      message.type === "assistant" &&
      !message.parent_tool_use_id &&
      !context.reasoning.snapshots.has(message.uuid)
    ) {
      context.reasoning.snapshots.add(message.uuid);
      // The SDK snapshots each completed block; count thinking blocks separately to preserve streamed ids.
      for (const block of message.message.content) {
        if (block.type === "text") {
          const assistant = context.assistant;
          const index = assistant.snapshotBlockIndex.get(message.message.id) ?? 0;
          assistant.snapshotBlockIndex.set(message.message.id, index + 1);
          const itemId = `${message.message.id}:text:${index}`;
          const streamed = assistant.streamItems.get(itemId);
          if (streamed === undefined) {
            unstreamedSnapshotText.push(block.text);
          } else {
            const text =
              streamed.text !== null && (!block.text || block.text === streamed.text)
                ? streamed.text
                : yield* ctx.ops.assistantDeltas.complete({
                    turnId: context.nativeTurnId,
                    itemId,
                    ...(block.text ? { finalText: block.text } : {}),
                    emitEmpty: false,
                  });
            streamed.text = text;
            if (text.length > 0) {
              streamedSnapshotReply = {
                nativeItemId: itemId,
                text,
                startedAt: streamed.startedAt,
              };
            }
          }
        }
        if (block.type !== "thinking") {
          const update = context.reasoning.lastThinking;
          context.reasoning.lastThinking = null;
          if (
            block.type === "tool_use" &&
            update !== null &&
            update.text.trim() !== "" &&
            update.messageId === message.message.id &&
            update.followsThinking &&
            claudeWritesUpdatesAsThinking(message.message.model)
          ) {
            yield* ctx.ops.emitAssistantTextArtifacts({
              context,
              nativeItemId: update.itemId,
              text: update.text,
            });
          }
          continue;
        }
        const index = context.reasoning.snapshotBlockIndex.get(message.message.id) ?? 0;
        context.reasoning.snapshotBlockIndex.set(message.message.id, index + 1);
        const itemId = `${message.message.id}:thinking:${index}`;
        yield* ctx.ops.ensureReasoningBlock(context, itemId);
        const finalText = block.thinking || context.reasoning.blocks.get(itemId)?.text;
        const completedText = yield* ctx.ops.reasoningDeltas.complete({
          turnId: context.nativeTurnId,
          itemId,
          ...(finalText ? { finalText } : {}),
          emitEmpty: false,
        });
        const previous = context.reasoning.lastThinking;
        // Empty thinking from default display still precedes a pre-tool update.
        context.reasoning.lastThinking = {
          messageId: message.message.id,
          itemId,
          text: completedText,
          followsThinking: previous !== null && previous.messageId === message.message.id,
        };
      }
      // A repeated snapshot frame must not re-emit streamed text under its uuid.
      if (streamedSnapshotReply !== null && unstreamedSnapshotText.join("").length === 0) {
        context.assistant.emittedNativeItemIds.add(message.uuid);
      }
    }

    if (message.type === "assistant" && input.replayed !== true) {
      if (message.parent_tool_use_id === null) {
        // CLI notices and API errors arrive as assistant messages from "<synthetic>".
        if (message.message.model && message.message.model !== "<synthetic>") {
          context.rootModels.add(message.message.model);
          context.executedModel = resolveClaudeReportedModelSlug(
            ctx.adapter.modelCatalog,
            message.message.model,
          );
        }
        // Subagent uuids exist only in the sidechain transcript, so resume and fork cannot target them.
        context.nativeMessageCursor = message.uuid;
        context.latestAssistantRateLimit =
          message.error === "rate_limit" ? { type: null, resetAt: null } : null;
        if (message.error === "rate_limit" && isClaudeBlockedAssistantRateLimit(message)) {
          const info = message.api_error_params.rate_limit_info;
          const overageAllowed =
            info.overageStatus === "allowed" ||
            info.overageStatus === "allowed_warning" ||
            info.isUsingOverage === true ||
            info.overageInUse === true;
          if (!overageAllowed) {
            context.latestAssistantRateLimit = {
              type: typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown",
              resetAt: claudeUsageLimitResetAt(info.resetsAt),
            };
          }
        }
        if (message.error === "authentication_failed") {
          context.authenticationFailureMessage = claudeSignedOutMessage({
            configDir: adapterOptions.environment.CLAUDE_CONFIG_DIR,
            cwd: path.resolve(context.input.runtimePolicy.cwd ?? "."),
          });
        }
      }
    }

    if (
      message.type === "system" &&
      message.subtype === "status" &&
      (message.compact_result !== undefined ||
        (message.status === null && message.permissionMode === undefined))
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
    }

    // Every trigger discards the conversation, so reset whatever the trigger is.
    if (message.type === "conversation_reset") {
      deliveredAppContext.set(context.nativeThreadId, new Map());
      context.appContextOffered = undefined;
      if (context.streamUsage !== null) context.streamUsage.usage = null;
      context.compactionTokens = 0;
      yield* ctx.ops.emitContextUsage(context, 0);
      return;
    }

    if (
      message.type === "system" &&
      (message.subtype === "compact_boundary" ||
        (message.subtype === "status" && message.status === "compacting"))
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
      return;
    }

    if (
      message.type === "system" &&
      (message.subtype === "model_refusal_fallback" ||
        (message.subtype === "informational" && message.level !== "info"))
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
      const now = yield* DateTime.now;
      const nativeItemId = message.uuid;
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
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
          type: "system_notice",
          status: "completed",
          title: message.content,
          message: message.content,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
      return;
    }

    if (message.type === "system" && message.subtype === "api_retry") {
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
      const state: ActiveClaudeProviderRetry = {
        retry,
        failure,
        startedAt: previous?.startedAt ?? updatedAt,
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
      if (previous === undefined) {
        yield* ctx.ops
          .failExpiredProviderRetry(context, state.startedAt)
          .pipe(Effect.delay(PROVIDER_RETRY_BUDGET_MS), Effect.forkIn(sessionScope));
      }
      return;
    }

    if (message.type === "assistant" && input.replayed !== true) {
      if (message.message.model !== "<synthetic>") {
        const now = yield* DateTime.now;
        yield* ctx.ops.completeProviderRetry(context, now);
      }
      // CLI-generated <synthetic> frames report zero usage, not context usage.
      if (
        message.parent_tool_use_id === null &&
        message.message.usage != null &&
        message.message.model !== "<synthetic>"
      ) {
        const snapshotUsage = message.message.usage;
        const stream = context.streamUsage;
        if (stream === null || stream.messageId !== message.message.id) {
          context.streamUsage = { messageId: message.message.id, usage: snapshotUsage };
          yield* ctx.ops.emitContextUsage(context, snapshotUsage);
        } else if (
          stream.usage !== null &&
          claudeMessageInputTokens(stream.usage) <= 0 &&
          claudeMessageInputTokens(snapshotUsage) > 0
        ) {
          stream.usage = {
            ...snapshotUsage,
            output_tokens: Math.max(
              optionalClaudeUsageTokenCount(snapshotUsage.output_tokens) ?? 0,
              optionalClaudeUsageTokenCount(stream.usage.output_tokens) ?? 0,
            ),
          };
          yield* ctx.ops.emitContextUsage(context, stream.usage);
        }
      }
      const parentToolUseId = message.parent_tool_use_id;
      const snapshotModel =
        typeof message.message.model === "string" ? message.message.model.trim() : "";
      // "<synthetic>" identifies CLI notices, not the subagent model.
      const model =
        snapshotModel.length === 0 || snapshotModel === "<synthetic>"
          ? undefined
          : canonicalClaudeSubagentModel(ctx.adapter.modelCatalog, snapshotModel);
      if (parentToolUseId !== null && model !== undefined) {
        const subagent = yield* ctx.ops.resolveSubagentByToolUseId(context, parentToolUseId);
        if (subagent === undefined) {
          rememberPendingClaudeSubagentLaunch(pendingSubagentLaunchesByToolUseId, parentToolUseId, {
            model,
          });
        } else if (subagent.task.status === "running" && subagent.task.model !== model) {
          yield* ctx.ops.updateClaudeSubagentNode({
            context,
            taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
            toolUseId: parentToolUseId,
            model,
            status: subagent.task.status,
          });
        }
      }
    }

    const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
    if (
      frameParentToolUseId !== null &&
      (yield* ctx.ops.resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
    ) {
      const droppedToolUseId = yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
        const frames = current.get(frameParentToolUseId) ?? [];
        if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
          return [frameParentToolUseId, current] as const;
        }
        const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
        const oldest = next.keys().next();
        if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
          next.delete(oldest.value);
          return [oldest.value, next] as const;
        }
        return [null, next] as const;
      });
      if (droppedToolUseId !== null) {
        yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
          providerTurnId: context.providerTurnId,
          parentToolUseId: droppedToolUseId,
        });
      }
      return;
    }

    if (isClaudeBackgroundTasksChangedMessage(message)) {
      yield* ctx.ops.applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: context,
      });
      return;
    }

    if (message.type === "system" && message.subtype === "task_started") {
      if (isClaudeNonSubagentTask(message)) {
        const tailedCall =
          message.tool_use_id === undefined
            ? undefined
            : ctx.ops.findToolCall(context, message.tool_use_id);
        if (
          liveQuery.taskOutputRoot !== undefined &&
          message.task_type === "local_bash" &&
          // Older Claude Code builds omit the flag on foreground calls.
          message.is_backgrounded !== true &&
          tailedCall?.classification.itemType === "command_execution" &&
          !taskOutputTails.has(tailedCall.nativeItemId)
        ) {
          const itemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: tailedCall.nativeItemId,
          });
          const stop = yield* Deferred.make<void>();
          const fiber = yield* tailClaudeTaskOutput({
            root: liveQuery.taskOutputRoot,
            sessionId: message.session_id,
            taskId: message.task_id,
            stop,
            onChunk: (chunk) =>
              ctx.ops.emitProviderEvent({
                type: "command_output.delta",
                driver: CLAUDE_PROVIDER,
                threadId: tailedCall.threadId,
                itemId,
                chunk,
              }),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.forkIn(sessionScope),
          );
          taskOutputTails.set(tailedCall.nativeItemId, { fiber, stop });
        }
        context.ignoredTaskIds.add(message.task_id);
        yield* ctx.ops.applyBackgroundTaskRosterMessage({
          nativeThreadId: liveQuery.nativeThreadId,
          message,
          activeContext: context,
        });
      } else {
        const launch =
          message.tool_use_id === undefined
            ? undefined
            : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
        if (message.tool_use_id !== undefined) {
          pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
        }
        const owner =
          launch?.ownerToolUseId === undefined
            ? undefined
            : yield* ctx.ops.resolveSubagentByToolUseId(context, launch.ownerToolUseId);
        // Nested subagents default to their owner's model.
        const model = launch?.model ?? owner?.task.model ?? undefined;
        if (
          message.is_backgrounded === true &&
          !(yield* ctx.ops.isNestedSubagentTask(message.task_id))
        ) {
          yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
            new Set(current).add(message.task_id),
          );
        }
        yield* ctx.ops.recoverResumedClaudeSubagent({
          context,
          nativeThreadId: liveQuery.nativeThreadId,
          taskId: message.task_id,
          toolUseId: message.tool_use_id,
          title: message.description,
        });
        const isWorkflow = claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
        const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;

        yield* ctx.ops.updateClaudeSubagentNode({
          context,
          taskId: message.task_id,
          ...(message.task_type === undefined ? {} : { nativeTaskType: message.task_type }),
          ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
          ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
          ...(model === undefined ? {} : { model }),
          ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
          ...(owner === undefined ? {} : { owner }),
          ...(isWorkflow
            ? {
                workflowFrame: message,
                ...(workflowName === undefined ? {} : { workflowName }),
              }
            : {}),

          title: message.description,
          status: "running",
          reopen: true,
          ...(message.run_id === undefined ? {} : { nativeRunId: message.run_id }),
        });
        const forkedSkillToolUseId = claudeForkedSkillToolUseId(message);
        if (forkedSkillToolUseId !== undefined) {
          forkedSkillToolUseIdsByTaskId.set(message.task_id, forkedSkillToolUseId);
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            new Map(current).set(forkedSkillToolUseId, message.task_id),
          );
          const previous = forkedSkillTranscripts.get(forkedSkillToolUseId);
          if (previous !== undefined) yield* Fiber.interrupt(previous.fiber);
          const shownUuids = new Set<string>();
          const finish = yield* Deferred.make<void>();
          const fiber = yield* ctx.ops
            .followForkedSkillTranscript(context, message.task_id, shownUuids, finish)
            .pipe(Effect.forkIn(sessionScope));
          forkedSkillTranscripts.set(forkedSkillToolUseId, { fiber, shownUuids, finish });
        }
        yield* Ref.update(wakeBuffers, (current) => {
          const entry = current.get(liveQuery.nativeThreadId);
          if (entry === undefined) return current;
          const replayIndex = entry.messages.indexOf(message);
          const messages = entry.messages.filter(
            (buffered, index) =>
              !(
                (replayIndex === -1 || index < replayIndex) &&
                buffered.type === "system" &&
                (buffered.subtype === "task_started" || buffered.subtype === "task_notification") &&
                buffered.task_id === message.task_id
              ),
          );
          return messages.length === entry.messages.length
            ? current
            : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
        });
      }
    }

    if (
      message.type === "system" &&
      (message.subtype as string) === "session_title_changed" &&
      "title" in message &&
      typeof message.title === "string"
    ) {
      context.nativeSessionTitle = normalizeClaudeSessionTitle(message.title);
    }

    if (
      message.type === "result" &&
      message.subtype === "success" &&
      !message.is_error &&
      message.local_command === "rename" &&
      context.nativeSessionTitle !== null
    ) {
      const title = context.nativeSessionTitle;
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
    }

    if (message.type === "system" && message.subtype === "task_progress") {
      const progress = message.description.trim();
      const isBackgroundTask = yield* ctx.ops.hasPendingBackgroundTaskOnNativeThread(
        liveQuery.nativeThreadId,
        message.task_id,
      );
      const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
      const isWorkflowCoordinator =
        (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !==
        undefined;
      if (
        (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
        !context.ignoredTaskIds.has(message.task_id) &&
        !isBackgroundTask
      ) {
        yield* ctx.ops.updateClaudeSubagentNode({
          context,
          taskId: message.task_id,
          ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
          ...(progress.length === 0 ? {} : { progress }),
          workflowFrame: message,
          status: "running",
        });
      }
    }

    if (message.type === "system" && message.subtype === "task_notification") {
      const isRegistered = (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
      // A task whose start is still held for the next wake drain has no
      // node to finish yet; hold its outcome behind that start, or the
      // drain replays the start alone and the task stays running.
      if (!isRegistered) {
        yield* Ref.update(wakeBuffers, (current) => {
          const entry = current.get(liveQuery.nativeThreadId);
          if (
            entry === undefined ||
            entry.messages.includes(message) ||
            !entry.messages.some(
              (buffered) =>
                buffered.type === "system" &&
                buffered.subtype === "task_started" &&
                buffered.task_id === message.task_id,
            )
          ) {
            return current;
          }
          return new Map(current).set(liveQuery.nativeThreadId, {
            ...entry,
            messages: [...entry.messages, message],
          });
        });
      }
      if (!appliedSubagentOutcomes.has(message) && isRegistered) {
        yield* ctx.ops.discardBufferedSubagentStarts(
          liveQuery.nativeThreadId,
          message.task_id,
          message,
        );
      }
      const wasBackgroundTask = yield* ctx.ops.isKnownOpaqueBackgroundTaskOnNativeThread(
        liveQuery.nativeThreadId,
        message.task_id,
      );
      if (!isClaudeProviderContinuationTurn(context.input)) {
        if (wasBackgroundTask) {
          yield* ctx.ops.recordWakeReport(
            liveQuery.nativeThreadId,
            message.task_id,
            yield* ctx.ops.opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
          );
        } else if (
          !wasBackgroundTask &&
          (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
        ) {
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
          yield* ctx.ops.recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
            kind: "subagent",
            label: registered?.task.title ?? undefined,
            outcome: ctx.ops.claudeTaskOutcome(message.status),
            childThreadId: registered?.childThreadId,
          });
        }
      }
      yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
        if (!current.has(message.task_id)) return current;
        const updated = new Set(current);
        updated.delete(message.task_id);
        return updated;
      });
      yield* ctx.ops.applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: context,
      });
      if (
        !wasBackgroundTask &&
        !context.ignoredTaskIds.has(message.task_id) &&
        !appliedSubagentOutcomes.has(message)
      ) {
        // A forked skill's summary is only its name; its last reply is the report.
        const result = forkedSkillToolUseIdsByTaskId.delete(message.task_id)
          ? ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.lastAssistantText ??
            undefined)
          : message.summary;
        yield* ctx.ops.updateClaudeSubagentNode({
          context,
          taskId: message.task_id,
          ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
          workflowFrame: message,
          nativeOutcome: message,
          ...(result === undefined ? {} : { result }),
          status:
            message.status === "completed"
              ? "completed"
              : message.status === "stopped"
                ? "cancelled"
                : "failed",
        });
      }
      if (wasBackgroundTask) {
        yield* ctx.ops.clearOpaqueBackgroundTaskReplayTombstone(
          liveQuery.nativeThreadId,
          message.task_id,
        );
      }
    }

    const toolPresentations = claudeToolPresentationsFromAssistantMessage(message);
    for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
      const nativeToolInput = claudeNativeToolInputFromUnknown(toolUse.input);
      if (toolUse.name === "Agent") {
        rememberClaudeSubagentLaunch(
          ctx.adapter.modelCatalog,
          context,
          pendingSubagentLaunchesByToolUseId,
          toolUse.id,
          nativeToolInput,
          parentToolUseIdFromSdkMessage(message),
        );
        continue;
      }
      if (toolUse.name === "TodoWrite" && parentToolUseIdFromSdkMessage(message) === null) {
        yield* ctx.ops
          .emitClaudePlanProjection({
            context,
            nativeItemId: toolUse.id,
            kind: "todo_list",
            steps: claudeTodoSteps(nativeToolInput),
          })
          .pipe(Effect.orDie);
      }
      yield* ctx.ops.ensureToolCallStarted({
        context,
        nativeItemId: toolUse.id,
        toolName: toolUse.name,
        toolInput: nativeToolInput,
        parentToolUseId: parentToolUseIdFromSdkMessage(message),
        presentation:
          toolPresentations.get(toolUse.id) ??
          mcpToolPresentation({
            toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
          }),
      });
      const heldPlan = heldProposedPlansByToolUseId.get(toolUse.id);
      if (heldPlan !== undefined) {
        heldProposedPlansByToolUseId.delete(toolUse.id);
        yield* ctx.ops
          .emitClaudePlanProjection({
            context,
            nativeItemId: toolUse.id,
            kind: "proposed_plan",
            markdown: heldPlan,
          })
          .pipe(Effect.orDie);
      }
    }

    for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
      // A foreground fork's stream opens with a placeholder result for its own launch call.
      if (parentToolUseIdFromSdkMessage(message) === toolResult.tool_use_id) continue;
      const subagent = yield* ctx.ops.resolveSubagentByToolUseId(context, toolResult.tool_use_id);
      const runHandles = parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output));
      if (subagent !== undefined && runHandles !== undefined) {
        yield* ctx.ops.updateClaudeSubagentNode({
          context,
          taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
          toolUseId: toolResult.tool_use_id,
          workflowRunHandles: runHandles,
          status: "running",
        });
      }
      // Resume tool results only acknowledge delivery; only Agent launch results may settle subagents.
      // Agent tool_uses project as subagent rows and never enter toolCalls.
      if (
        subagent !== undefined &&
        ctx.ops.findToolCall(context, toolResult.tool_use_id) === undefined
      ) {
        if (!claudeToolResultSettlesSubagent(toolResult, output)) continue;
        const result = claudeSubagentResultText(output);
        yield* ctx.ops.updateClaudeSubagentNode({
          context,
          taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
          toolUseId: toolResult.tool_use_id,
          ...(result.length === 0 ? {} : { result }),
          status: isClaudeToolResultError(toolResult) ? "failed" : "completed",
        });
        continue;
      }
      const parentToolUseId = parentToolUseIdFromSdkMessage(message);
      const toolCall =
        ctx.ops.findToolCall(context, toolResult.tool_use_id) ??
        (yield* ctx.ops.ensureToolCallStarted({
          context,
          nativeItemId: toolResult.tool_use_id,
          toolName: toolNameFromClaudeToolResult(toolResult),
          toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
          parentToolUseId,
        }));
      const appOutput =
        parentToolUseId === null && toolCall.runId !== null && !isClaudeToolResultError(toolResult)
          ? yield* ctx.ops.captureClaudeMcpApp({ liveQuery, toolCall, output })
          : undefined;
      yield* ctx.ops.settleToolCall({
        context,
        toolCall,
        registry: ctx.ops.toolCallsFor(context, toolCall),
        message,
        toolResult,
        output:
          appOutput ??
          (toolCall.toolName.startsWith("mcp__") ? withoutForgedMcpApp(output) : output),
        completedAt: yield* DateTime.now,
      });
      // Subagents write to the session's shared task store, so their
      // task tools update the parent turn's list. Failed or never-run
      // calls changed nothing.
      if (
        claudeToolNonExecutionKind(message, toolResult.tool_use_id) === undefined &&
        !isClaudeToolResultError(toolResult) &&
        CLAUDE_TASK_TOOL_NAMES.has(toolCall.toolName)
      ) {
        const taskLists = yield* Ref.get(taskListsByNativeThread);
        const knownTaskList = taskLists.get(liveQuery.nativeThreadId);
        const outputValue = claudeNativeToolOutputValue(output);
        // A structured TaskList already supplies a snapshot. Anything else, including
        // a subagent's text-only TaskList, needs Claude's persisted list once;
        // afterward the cache also records an unavailable store.
        const storedTaskList =
          !taskLists.has(liveQuery.nativeThreadId) &&
          !(
            toolCall.toolName === "TaskList" && Array.isArray(claudeTaskField(outputValue, "tasks"))
          )
            ? yield* readClaudeTaskList({
                environment: adapterOptions.environment,
                cwd: context.input.runtimePolicy.cwd,
                nativeThreadId: liveQuery.nativeThreadId,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              )
            : undefined;
        const taskList =
          applyClaudeTaskTool(
            knownTaskList ?? storedTaskList ?? new Map(),
            toolCall.toolName,
            claudeNativeToolInputValue(toolCall.input),
            outputValue,
          ) ?? storedTaskList;
        yield* Ref.set(
          taskListsByNativeThread,
          new Map(taskLists).set(liveQuery.nativeThreadId, taskList ?? knownTaskList),
        );
        if (taskList !== undefined) {
          yield* ctx.ops
            .emitClaudePlanProjection({
              context,
              nativeItemId: `claude-tasks:${context.providerTurnId}`,
              kind: "todo_list",
              steps: claudeTaskSteps(taskList),
            })
            .pipe(Effect.orDie);
        }
      }
    }

    const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
    if (message.type === "assistant" && assistantParentToolUseId !== null) {
      const thinking = message.message.content.flatMap((block) =>
        block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
      );
      const subagent =
        thinking.length === 0
          ? undefined
          : yield* ctx.ops.resolveSubagentByToolUseId(context, assistantParentToolUseId);
      if (subagent !== undefined) {
        yield* ctx.ops.emitSubagentThinking(
          ctx.ops.subagentProjectionTarget(subagent),
          message,
          yield* DateTime.now,
        );
      }
    }
    const assistantText = assistantTextFromSdkMessage(message);
    if (message.type === "assistant" && assistantParentToolUseId === null) {
      context.assistant.lastReply = streamedSnapshotReply;
    }
    if (
      assistantText !== null &&
      assistantText.text.length > 0 &&
      assistantParentToolUseId !== null
    ) {
      const subagent = yield* ctx.ops.resolveSubagentByToolUseId(context, assistantParentToolUseId);
      if (subagent === undefined) {
        return;
      }
      const now = yield* DateTime.now;
      const nativeMessageId =
        message.type === "assistant" && typeof message.message.id === "string"
          ? message.message.id
          : null;
      subagent.lastAssistantText =
        nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
          ? `${subagent.lastAssistantText ?? ""}\n${assistantText.text}`
          : assistantText.text;
      subagent.lastAssistantMessageId = nativeMessageId;
      yield* ctx.ops.emitSubagentConversationMessage({
        nativeItemId: assistantText.nativeItemId,
        threadId: subagent.childThreadId,
        rootNodeId: subagent.childRootNodeId,
        role: "assistant",
        text: assistantText.text,
        ordinal: ++subagent.nextChildItemOrdinal,
        now,
      });
      return;
    }
    if (isClaudeGoalAcknowledgement(message)) {
      // The CLI repeats a local command's output as the turn's result text.
      if (assistantText !== null) {
        context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
      }
      return;
    }
    // Claude Code echoes /compact's stdout ("Not enough messages to compact.") as a
    // synthetic assistant message. The compaction item reports that outcome; it is not a
    // reply.
    if (
      message.type === "assistant" &&
      "local_command_source" in message &&
      isCompactionCommandMessage({ role: "user", ...context.input.message })
    ) {
      return;
    }
    if (assistantText !== null && assistantText.text.length > 0) {
      const text =
        streamedSnapshotReply === null ? assistantText.text : unstreamedSnapshotText.join("");
      if (text.length === 0) return;
      const startedAt = yield* ctx.ops.emitAssistantTextArtifacts({
        context,
        nativeItemId: assistantText.nativeItemId,
        text,
      });
      if (startedAt !== undefined) {
        context.assistant.lastReply = {
          nativeItemId: assistantText.nativeItemId,
          text,
          startedAt,
        };
      }
      return;
    }

    if (
      isClaudeTaskNotificationOriginResult(message) &&
      !isClaudeProviderContinuationTurn(context.input) &&
      message.num_turns === 0
    ) {
      yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
        providerTurnId: context.providerTurnId,
        num_turns: message.num_turns,
        stop_reason: message.stop_reason,
        terminal_reason: message.terminal_reason,
        uuid: message.uuid,
        session_id: message.session_id,
        createdBy: context.input.message.createdBy,
        creationSource: context.input.message.creationSource,
      });
      return;
    }

    if (
      isClaudeTaskNotificationOriginResult(message) &&
      !isClaudeProviderContinuationTurn(context.input)
    ) {
      yield* ctx.ops.clearWakeReports(liveQuery.nativeThreadId);
      yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
        providerTurnId: context.providerTurnId,
        num_turns: message.num_turns,
        stop_reason: message.stop_reason,
        terminal_reason: message.terminal_reason,
        uuid: message.uuid,
        session_id: message.session_id,
        createdBy: context.input.message.createdBy,
        creationSource: context.input.message.creationSource,
      });
    }

    const resultText =
      message.type === "result" &&
      ((message.subtype === "success" && message.is_error) ||
        terminalStatusFromResult(message) === "failed")
        ? null
        : resultTextFromSdkMessage(message);
    if (
      // A /compact's result text reports the compaction ("Not enough messages to
      // compact."), which its compaction item already carries; it is not a reply.
      !(
        message.type === "result" &&
        message.subtype === "success" &&
        message.local_command === "compact"
      ) &&
      context.assistant.emittedNativeItemIds.size === 0 &&
      context.assistant.fallbackText.length === 0 &&
      resultText !== null &&
      resultText.text.length > 0 &&
      !context.assistant.noticeTexts.has(resultText.text) &&
      !context.assistant.noticeTexts.has(normalizeClaudeResultText(resultText.text))
    ) {
      context.assistant.fallbackText = resultText.text;
      context.assistant.fallbackNativeItemId = resultText.nativeItemId;
    }

    if (message.type === "result") {
      if (context === (yield* Ref.get(activeTurn))) {
        yield* ctx.ops.announceMcpSignIns(liveQuery, context);
      }
      const contextUsage = context.streamUsage?.usage ?? context.compactionTokens;
      if (resultsReportingNewContextWindow.has(message) && contextUsage !== undefined) {
        yield* ctx.ops.emitContextUsage(context, contextUsage);
      }
      const completedAt = yield* DateTime.now;
      const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
      const wasSteered = (yield* Ref.get(steeredTurns)).has(context.providerTurnId);
      ctx.ops.absorbHeldResult(context);
      if (!interrupted && wasSteered && isClaudeActiveSteeringAbortResult(message)) {
        const cutOffReply = context.assistant.lastReply;
        context.assistant.lastReply = null;
        if (message.terminal_reason === "aborted_streaming") {
          yield* ctx.ops.cutOffStreamedText(context);
        }
        if (message.terminal_reason === "aborted_streaming" && cutOffReply !== null) {
          yield* ctx.ops.publishAssistantArtifacts({
            context,
            ...cutOffReply,
            status: "interrupted",
            completedAt,
          });
        }
        context.steeredSegmentUsage.push(message.usage);
        context.steeredLedgerUsage = addClaudeLedgerUsage(
          context.steeredLedgerUsage,
          resultLedgerUsage.get(message),
        );
        return;
      }
      yield* Ref.update(steeredTurns, (current) => {
        const next = new Set(current);
        next.delete(context.providerTurnId);
        return next;
      });
      for (const taskId of context.subagentsByTaskId.keys()) {
        const model = yield* ctx.ops.transcriptModel(context, liveQuery.nativeThreadId, taskId);
        const status = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status;
        if (
          model !== undefined &&
          (status === "completed" || status === "failed" || status === "cancelled")
        ) {
          yield* ctx.ops.updateClaudeSubagentNode({ context, taskId, model, status });
        }
      }
      if (!isClaudeProviderContinuationTurn(context.input)) {
        yield* ctx.ops.markAbsorbedWake(liveQuery.nativeThreadId);
      }
      const usageLimited =
        context.authenticationFailureMessage === undefined &&
        (context.rejectedRateLimitTypes.size > 0 || context.latestAssistantRateLimit !== null) &&
        (message.subtype !== "success" ||
          message.api_error_status == null ||
          message.api_error_status === 429) &&
        (message.terminal_reason == null ||
          message.terminal_reason === "api_error" ||
          message.terminal_reason === "blocking_limit");
      // The CLI also labels 403 authentication_failed; show its text because login cannot grant access.
      const permissionDenied = message.subtype === "success" && message.api_error_status === 403;
      const rewrittenVersion = claudeRewrittenVersion(message, liveQuery.claudeCodeVersion);
      const endpointHost =
        rewrittenVersion === undefined
          ? undefined
          : customClaudeApiEndpointHost(
              (yield* readClaudeSettingsEnv(
                adapterOptions.settings,
                context.input.runtimePolicy.cwd ?? undefined,
                adapterOptions.environment,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              )).ANTHROPIC_BASE_URL ?? adapterOptions.environment.ANTHROPIC_BASE_URL,
            );
      const rewrittenVersionError =
        endpointHost === undefined
          ? undefined
          : `The custom API endpoint ${endpointHost} reported Claude Code ${rewrittenVersion}, but this session runs Claude Code ${liveQuery.claudeCodeVersion}. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.`;
      const failureHint = permissionDenied
        ? message.result
        : (context.authenticationFailureMessage ??
          (usageLimited
            ? "Claude usage limit reached. Send the message again once the limit resets."
            : rewrittenVersionError));
      // Usage-limited /compact reports success; fail it so queued messages wait for the limit to clear.
      const limitedCompaction =
        usageLimited && message.subtype === "success" && message.local_command === "compact"
          ? context.compactionFailure
          : null;
      const resultFailure = interrupted
        ? null
        : limitedCompaction !== null
          ? makeProviderFailure({
              class: "usage_limit",
              message: limitedCompaction.message ?? failureHint,
              code: "compaction_failed",
            })
          : providerFailureFromResult(
              message,
              bufferedResultArrivals.get(message) ?? completedAt,
              failureHint,
              usageLimited,
            );
      const resultResetAt = resultFailure?.class === "usage_limit" ? resultFailure.resetAt : null;
      // An untyped rejection without a reset is the gateway's own 429; its text names the reset.
      const resetTimes = Array.from(context.rateLimitResetTimes)
        .filter(([type, time]) => !(type === "unknown" && time === null && resultResetAt != null))
        .map(([, time]) => time);
      const assistantLimit = context.latestAssistantRateLimit;
      if (assistantLimit?.type != null && !context.rateLimitResetTimes.has(assistantLimit.type)) {
        resetTimes.push(assistantLimit.resetAt);
      }
      if (resultResetAt != null) {
        resetTimes.push(resultResetAt);
      }
      const resetAt =
        resetTimes.length > 0 && resetTimes.every((time) => time !== null)
          ? resetTimes.reduce((latest, time) => (time! > latest ? time! : latest), "")
          : null;
      const terminalFailure =
        resultFailure?.class === "usage_limit" ? { ...resultFailure, resetAt } : resultFailure;
      const status = interrupted
        ? "interrupted"
        : limitedCompaction !== null
          ? "failed"
          : terminalStatusFromResult(message, failureHint);
      // Claude answers a steer it has not read yet as the next native turn, which echoes
      // the steer. A result without echoes cannot prove that turn will come.
      if (
        status === "completed" &&
        terminalFailure === null &&
        context.pendingSteers.size > 0 &&
        claudeEchoedPromptUuids(message).length > 0
      ) {
        context.heldResult = message;
        // Claude ended its native turn on this reply; the run continues only for the steer.
        const answer = context.assistant.lastReply;
        if (answer !== null) {
          yield* ctx.ops.publishAssistantArtifacts({
            context,
            ...answer,
            createdAt: answer.startedAt,
            status: "completed",
            completedAt,
            finalAnswer: true,
          });
        }
        return;
      }
      yield* ctx.ops.finalizeActiveTurn({
        context,
        status,
        completedAt,
        result: message,
        ...(terminalFailure === null ? {} : { failure: terminalFailure }),
      });
    }
  });

  const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
    if (
      message.type !== "system" ||
      (message.subtype !== "task_started" &&
        message.subtype !== "task_progress" &&
        message.subtype !== "task_notification") ||
      message.tool_use_id === undefined ||
      !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
    ) {
      return [];
    }
    const toolUseId = message.tool_use_id;
    const taskId = message.task_id;
    yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
      current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
    );
    return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
      const frames = current.get(toolUseId);
      if (frames === undefined) {
        return [[] as ReadonlyArray<SDKMessage>, current] as const;
      }
      const next = new Map(current);
      next.delete(toolUseId);
      return [frames, next] as const;
    });
  });

  const routeSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    if (input.message.type !== "system" || input.message.subtype !== "task_started") {
      for (const message of yield* takeReleasableSubagentFrames(input.message)) {
        yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
      }
    }
    yield* handleSdkMessageFrame(input);
    for (const message of yield* takeReleasableSubagentFrames(input.message)) {
      yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
    }
  });

  const handleRoutedSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    const parentToolUseId = Reflect.get(input.message, "parent_tool_use_id");
    // The fork's frames end where the root turn resumes; a system frame (init) can come between.
    const forkFramesDone =
      input.message.type === "result" ||
      (input.message.type !== "system" && isClaudeRootTurnFrame(input.message));
    for (const [toolUseId, notification] of heldForkedSkillNotifications) {
      if (!forkFramesDone) break;
      heldForkedSkillNotifications.delete(toolUseId);
      forkedSkillTranscripts.delete(toolUseId);
      yield* routeSdkMessage({ query: input.query, message: notification });
    }
    if (input.message.type === "system" && input.message.subtype === "task_notification") {
      const forkedSkillToolUseId = forkedSkillToolUseIdsByTaskId.get(input.message.task_id);
      if (
        forkedSkillToolUseId !== undefined &&
        !heldForkedSkillNotifications.has(forkedSkillToolUseId)
      ) {
        // Read the rest of the transcript, including the report, before the fork can settle.
        const transcript = forkedSkillTranscripts.get(forkedSkillToolUseId);
        if (transcript !== undefined) {
          yield* Deferred.succeed(transcript.finish, undefined);
          yield* Fiber.join(transcript.fiber);
        }
        heldForkedSkillNotifications.set(forkedSkillToolUseId, input.message);
        return;
      }
    }
    const uuid = text(field(input.message, "uuid"));
    if (
      typeof parentToolUseId === "string" &&
      uuid !== undefined &&
      forkedSkillTranscripts.get(parentToolUseId)?.shownUuids.has(uuid) === true
    ) {
      return;
    }
    yield* routeSdkMessage(input);
  });

  const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
    new Set(
      context.heldRootFrames.flatMap((frame) =>
        parentToolUseIdFromSdkMessage(frame) === null
          ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
          : [],
      ),
    );

  const releaseHeldRootFrames = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
    context.promptEcho = "confirmed";
    const liveQuery = yield* Ref.get(queryContext);
    const held = context.heldRootFrames.splice(0);
    if (liveQuery === null) {
      return;
    }
    for (const message of held) {
      yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
    }
  });

  const handleSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    const message = input.message;
    const context = yield* Ref.get(activeTurn);
    const liveQuery = yield* Ref.get(queryContext);
    // The API answering again is recovery; a long text or tool input block emits nothing
    // else. Judged here, in arrival order: held and buffered frames are handled later.
    if (
      context !== null &&
      liveQuery?.query === input.query &&
      message.type === "stream_event" &&
      message.event.type === "message_start"
    ) {
      yield* ctx.ops.completeProviderRetry(context, yield* DateTime.now);
    }
    if (context !== null && context.pendingSteers.size > 0 && liveQuery?.query === input.query) {
      yield* ctx.ops.markSteersAccepted(context, message);
    }
    if (
      context?.promptUuid === null &&
      liveQuery?.query === input.query &&
      isClaudeRootTurnFrame(message)
    ) {
      context.nativeWakeStarted = true;
    }
    if (
      context === null ||
      context.promptUuid === null ||
      context.promptEcho === "confirmed" ||
      liveQuery?.query !== input.query
    ) {
      yield* handleRoutedSdkMessage(input);
      return;
    }
    if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
      if (liveQuery.promptEchoMode === "unknown" || liveQuery.promptEchoMode === "acknowledged") {
        liveQuery.promptEchoMode =
          message.type !== "result" && context.gatedFramesBeforeEcho === 0
            ? "early"
            : "result_only";
      }
      yield* releaseHeldRootFrames(context);
      yield* handleRoutedSdkMessage(input);
      return;
    }
    const lifecycle = claudePromptLifecycle(message);
    if (lifecycle?.uuid === context.promptUuid) {
      if (liveQuery.promptEchoMode === "unknown") {
        liveQuery.promptEchoMode = "acknowledged";
      }
      if (lifecycle.state === "started") {
        context.promptStarted = true;
      }
      // Previously recorded prompt uuids complete without starting a turn.
      if (lifecycle.state === "completed" && !context.promptStarted) {
        yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
          providerTurnId: context.providerTurnId,
          promptUuid: context.promptUuid,
        });
        yield* ctx.ops.finalizeActiveTurn({
          context,
          status: "failed",
          completedAt: yield* DateTime.now,
          failure: makeProviderFailure({
            class: "provider_error",
            message: "Claude acknowledged the message but never started a turn for it.",
          }),
        });
        return;
      }
    }
    if (!isClaudePromptEchoGatedFrame(message)) {
      if (
        context.heldRootFrames.length > 0 &&
        claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
      ) {
        context.heldRootFrames.push(message);
        return;
      }
      yield* handleRoutedSdkMessage(input);
      return;
    }
    context.gatedFramesBeforeEcho += 1;
    if (
      message.type === "result" &&
      isClaudeResultForOtherTurn({
        message,
        promptUuid: context.promptUuid,
        steerUuids: context.steerUuids,
        promptEchoMode: liveQuery.promptEchoMode,
      })
    ) {
      const held = context.heldRootFrames.splice(0);
      context.gatedFramesBeforeEcho = 0;
      if (message.num_turns === 0) {
        context.heldRootFrames.push(...held);
        yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
          providerTurnId: context.providerTurnId,
          origin: message.origin?.kind,
          uuid: message.uuid,
        });
        return;
      }
      if (liveQuery.promptEchoMode === "early") {
        yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
          providerTurnId: context.providerTurnId,
          origin: message.origin?.kind,
          heldFrames: held.length,
        });
        for (const frame of [...held, message]) {
          yield* ctx.ops.bufferWakeMessage({
            nativeThreadId: liveQuery.nativeThreadId,
            message: frame,
          });
        }
        return;
      }
      // Foreign output already streamed; exclude its result so only the prompt's own echoing result settles the turn.
      if (isClaudeTaskNotificationOriginResult(message)) {
        yield* ctx.ops.clearWakeReports(liveQuery.nativeThreadId);
      }
      yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
        providerTurnId: context.providerTurnId,
        origin: message.origin?.kind,
        num_turns: message.num_turns,
        uuid: message.uuid,
      });
      return;
    }
    if (liveQuery.promptEchoMode !== "early") {
      yield* handleRoutedSdkMessage(input);
      return;
    }
    if (message.type !== "result") {
      context.heldRootFrames.push(message);
      return;
    }
    yield* releaseHeldRootFrames(context);
    yield* handleRoutedSdkMessage(input);
  });

  return { heldToolUseIds, releaseHeldRootFrames, handleSdkMessage } satisfies Pick<
    ClaudeOps,
    "heldToolUseIds" | "releaseHeldRootFrames" | "handleSdkMessage"
  >;
}
