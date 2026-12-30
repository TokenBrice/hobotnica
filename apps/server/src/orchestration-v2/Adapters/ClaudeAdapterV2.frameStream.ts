import type {
  ClaudeMessageUsage,
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
} from "./ClaudeAdapterV2.types.ts";
import { optionalClaudeUsageTokenCount, claudeMessageInputTokens } from "./claudeTurnResult.ts";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import { claudeWritesUpdatesAsThinking } from "./ClaudeAdapterV2.turn.ts";
import * as DateTime from "effect/DateTime";
import {
  claudeUsageLimitResetAt,
  isClaudeBlockedAssistantRateLimit,
} from "./ClaudeAdapterV2.failures.ts";
import { resolveClaudeReportedModelSlug } from "../../provider/ClaudeModelCatalog.ts";
import { claudeSignedOutMessage } from "../../provider/Drivers/ClaudeHome.ts";
import {
  canonicalClaudeSubagentModel,
  rememberPendingClaudeSubagentLaunch,
} from "./ClaudeAdapterV2.subagent.ts";
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";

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

/** Text of a root assistant snapshot, split by whether the stream already delivered it. */
export interface ClaudeAssistantSnapshot {
  // Snapshot text the stream did not deliver, once any of it streamed.
  readonly unstreamedText: ReadonlyArray<string>;
  readonly streamedReply: ActiveClaudeTurnContext["assistant"]["lastReply"];
}

export function makeClaudeStreamFrames(ctx: ClaudeSessionContext) {
  const { adapterOptions, path } = ctx.adapter;
  const { pendingSubagentLaunchesByToolUseId } = ctx.state;

  const handleStreamEvent = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    message: SDKPartialAssistantMessage,
  ) {
    const event = message.event;
    const reasoning = context.reasoning;
    if (event.type === "message_start") {
      reasoning.messageId = event.message.id;
      reasoning.streamBlocks.clear();
      context.assistant.streamBlocks.clear();
      const usage: ClaudeMessageUsage = event.message.usage ?? {};
      context.streamUsage = { messageId: event.message.id, usage };
      yield* ctx.ops.emitContextUsage(context, usage, true);
    } else if (event.type === "message_stop") {
      if (reasoning.messageId !== null) {
        reasoning.messageId = null;
        yield* ctx.ops.scheduleSteerBackgroundMoves(context, liveQuery);
      }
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
  });

  const projectAssistantSnapshot = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKAssistantMessage,
  ) {
    const unstreamedSnapshotText: Array<string> = [];
    let streamedSnapshotReply: NonNullable<
      ActiveClaudeTurnContext["assistant"]["lastReply"]
    > | null = null;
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
    return {
      unstreamedText: unstreamedSnapshotText,
      streamedReply: streamedSnapshotReply,
    } satisfies ClaudeAssistantSnapshot;
  });

  const recordRootAssistantFrame = (
    context: ActiveClaudeTurnContext,
    message: SDKAssistantMessage,
  ) => {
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
  };

  const recordAssistantUsage = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKAssistantMessage,
  ) {
    // A subagent's frames say nothing about the root request that is retrying.
    if (message.parent_tool_use_id == null && message.message.model !== "<synthetic>") {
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
  });

  const projectRootAssistantText = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    assistantText: { readonly nativeItemId: string; readonly text: string },
    snapshot: ClaudeAssistantSnapshot,
  ) {
    const text =
      snapshot.streamedReply === null ? assistantText.text : snapshot.unstreamedText.join("");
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
  });

  return {
    handleStreamEvent,
    projectAssistantSnapshot,
    recordRootAssistantFrame,
    recordAssistantUsage,
    projectRootAssistantText,
  };
}
