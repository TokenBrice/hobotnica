import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import type {
  ActiveClaudeTurnContext,
  ClaudeSubagentProjectionTarget,
  ClaudeLiveQueryContext,
} from "./ClaudeAdapterV2.types.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
} from "../workflowAgentTranscript.ts";
import * as Option from "effect/Option";
import { mergeWorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import type { WorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import {
  isClaudeTranscriptTurnEnd,
  isClaudeTranscriptConversationLine,
} from "./ClaudeAdapterV2.transcript.ts";
import type { SDKMessage, SDKAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_WORKFLOW_TASK_TYPE } from "./claudeWorkflowProgress.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { textFromClaudeContent } from "./ClaudeAdapterV2.turn.ts";
import { text, field } from "../unknownField.ts";
import {
  claudeToolPresentationsFromAssistantMessage,
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultEntriesFromMessage,
} from "./claudeToolProjection.ts";
import {
  claudeNativeToolInputFromUnknown,
  claudeToolResultSettlesSubagent,
  isClaudeToolResultError,
  toolNameFromClaudeToolResult,
  EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
  parentToolUseIdFromSdkMessage,
} from "./ClaudeAdapterV2.tools.ts";
import { mcpToolPresentation } from "@hobotnica/provider-core/server/mcpToolPresentation";
import {
  claudeConfigDir,
  claudeProjectFileCandidates,
  customClaudeConfigDir,
  isSafeClaudeFileId,
} from "./claudeTranscriptFiles.ts";
import {
  WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS,
  type makeClaudeWorkflowMembers,
} from "./ClaudeAdapterV2.workflowMembers.ts";

const CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL = "1 second";
// Covers the last read and one flush; a stalled mount must not hold the session's frames.
const CLAUDE_FORKED_SKILL_FINISH_TIMEOUT = "2 seconds";

export function makeClaudeTranscriptSettlement(
  ctx: ClaudeSessionContext,
  workflowFlushLeft: ReturnType<typeof makeClaudeWorkflowMembers>["workflowFlushLeft"],
) {
  const { adapterOptions, path, fileSystem } = ctx.adapter;
  const { activeTurn, queryContext, sessionSubagentTaskIdsByToolUseId, sessionSubagentsByTaskId } =
    ctx.state;

  // Claude Code records the effort a subagent ran at only in its transcript.
  const findSubagentTranscriptDir = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
  ) {
    const cwd = context.input.runtimePolicy.cwd;
    if (cwd === null || !isSafeClaudeFileId(taskId)) return undefined;
    const { environment } = adapterOptions;
    const candidates = yield* claudeProjectFileCandidates({
      fileSystem,
      path,
      configDir: yield* claudeConfigDir(path, environment, cwd),
      segments: [context.nativeThreadId, "subagents", `agent-${taskId}.jsonl`],
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const candidate of candidates) {
      if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return {
          transcriptDir: path.dirname(candidate),
          configDir: customClaudeConfigDir(path, environment, cwd),
        };
      }
    }
    return undefined;
  });

  const readSubagentTranscriptEffort = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
    completed: boolean,
  ) {
    const located = yield* findSubagentTranscriptDir(context, taskId);
    if (located === undefined) return undefined;
    const { transcriptDir, configDir } = located;
    let metadata: WorkflowAgentMetadata = {};
    let cursor = initialWorkflowAgentTranscriptCursor;
    const read = Effect.fnUntraced(function* () {
      while (metadata.messageId === undefined) {
        const next = yield* readWorkflowAgentTranscript({
          transcriptDir,
          agentId: taskId,
          cursor,
          ...(configDir === undefined ? {} : { configDir }),
        }).pipe(Effect.option);
        if (Option.isNone(next)) return false;
        metadata = mergeWorkflowAgentMetadata(next.value.lines, metadata);
        const advanced = next.value.cursor.offset !== cursor.offset;
        cursor = next.value.cursor;
        if (!next.value.truncated || !advanced) break;
      }
      return true;
    });
    // A completed subagent can settle before its first reply is flushed; wait out the flush once.
    if ((yield* read()) && completed && metadata.messageId === undefined) {
      yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
      yield* read();
    }
    return metadata.effort;
  });

  const finishForkedSkillTranscript = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    toolUseId: string,
  ) {
    const transcript = live.forkedSkills.transcripts.get(toolUseId);
    if (transcript === undefined || transcript.finished) return;
    // Read the rest of the transcript, including the report, before the fork can settle.
    yield* Deferred.succeed(transcript.finish, undefined);
    yield* Fiber.await(transcript.fiber).pipe(
      Effect.timeoutOption(CLAUDE_FORKED_SKILL_FINISH_TIMEOUT),
    );
    transcript.finished = true;
  });

  // Claude writes a transcript just after the outcome reaches the stream. The stream waits for it
  // here, before the frame takes the message lock, so approvals, steers and Stop are not held up.
  const settleTranscripts = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    message: SDKMessage,
  ) {
    const outcomes: Array<{ readonly taskId: string; readonly completed: boolean }> = [];
    if (message.type === "system" && message.subtype === "task_notification") {
      outcomes.push({ taskId: message.task_id, completed: message.status === "completed" });
    } else if (message.type === "user") {
      const taskIds = yield* Ref.get(sessionSubagentTaskIdsByToolUseId);
      for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
        const taskId = taskIds.get(toolResult.tool_use_id);
        if (
          taskId !== undefined &&
          parentToolUseIdFromSdkMessage(message) !== toolResult.tool_use_id &&
          claudeToolResultSettlesSubagent(toolResult, output)
        ) {
          outcomes.push({ taskId, completed: !isClaudeToolResultError(toolResult) });
        }
      }
    }
    if (outcomes.length === 0 || (yield* Ref.get(queryContext)) !== live) return;
    const context = (yield* Ref.get(activeTurn)) ?? live.lastTurn;
    if (context === null) return;
    for (const { taskId, completed } of outcomes) {
      const forkedSkillToolUseId = live.forkedSkills.toolUseIdsByTaskId.get(taskId);
      if (forkedSkillToolUseId !== undefined) {
        yield* finishForkedSkillTranscript(live, forkedSkillToolUseId);
      }
      const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
      if (subagent?.task.status !== "running") continue;
      if (
        subagent.task.workflow !== undefined ||
        subagent.nativeTaskType === CLAUDE_WORKFLOW_TASK_TYPE
      ) {
        live.settledTranscripts.flushedWorkflows.delete(taskId);
        if (message.type !== "system" || message.subtype !== "task_notification") continue;
        const left = yield* workflowFlushLeft(subagent, message);
        if (left <= 0) continue;
        yield* Effect.sleep(left);
        live.settledTranscripts.flushedWorkflows.add(taskId);
      } else if (subagent.effort === undefined && subagent.task.modelSelection !== undefined) {
        live.settledTranscripts.efforts.set(
          taskId,
          yield* readSubagentTranscriptEffort(context, taskId, completed),
        );
      }
    }
  });

  const takeSubagentEffort = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
    completed: boolean,
  ) {
    const efforts = (yield* Ref.get(queryContext))?.settledTranscripts.efforts;
    if (efforts?.has(taskId) !== true) {
      return yield* readSubagentTranscriptEffort(context, taskId, completed);
    }
    const effort = efforts.get(taskId);
    efforts.delete(taskId);
    return effort;
  });

  return {
    findSubagentTranscriptDir,
    finishForkedSkillTranscript,
    settleTranscripts,
    takeSubagentEffort,
  };
}

export function makeClaudeSubagentTranscripts(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;
  const { sessionSubagentsByTaskId } = ctx.state;

  const emitSubagentThinking = Effect.fnUntraced(function* (
    target: ClaudeSubagentProjectionTarget,
    message: SDKAssistantMessage,
    at: DateTime.Utc,
  ) {
    const thinking = message.message.content.flatMap((block) =>
      block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
    );
    for (const [index, text] of thinking.entries()) {
      const nativeItemId = `${message.uuid}:thinking:${index}`;
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: target.childThreadId,
          runId: null,
          nodeId: target.childRootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, nativeItemId),
          parentItemId: null,
          ordinal: target.nextOrdinal(),
          type: "reasoning",
          title: "Thinking",
          text,
          streaming: false,
          status: "completed",
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      });
    }
  });

  const projectSubagentTranscriptLine = Effect.fnUntraced(function* (
    target: ClaudeSubagentProjectionTarget,
    line: unknown,
  ) {
    if (!isClaudeTranscriptConversationLine(line)) return false;
    const at =
      Option.getOrUndefined(DateTime.make(text(field(line, "timestamp")) ?? "")) ??
      (yield* DateTime.now);
    const presentations = claudeToolPresentationsFromAssistantMessage(line);
    for (const toolUse of claudeToolUseBlocksFromAssistantMessage(line)) {
      if (target.toolCalls.has(toolUse.id)) continue;
      yield* ctx.ops.startSubagentToolCall(target, {
        nativeItemId: toolUse.id,
        toolName: toolUse.name,
        toolInput: claudeNativeToolInputFromUnknown(toolUse.input),
        presentation:
          presentations.get(toolUse.id) ??
          mcpToolPresentation({
            toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
          }),
        startedAt: at,
      });
    }
    for (const { toolResult, output } of claudeToolResultEntriesFromMessage(line)) {
      const toolCall =
        target.toolCalls.get(toolResult.tool_use_id) ??
        (yield* ctx.ops.startSubagentToolCall(target, {
          nativeItemId: toolResult.tool_use_id,
          toolName: toolNameFromClaudeToolResult(toolResult),
          toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
          presentation: undefined,
          startedAt: at,
        }));
      yield* ctx.ops.settleToolCall({
        context: null,
        toolCall,
        registry: target.toolCalls,
        message: line,
        toolResult,
        output,
        completedAt: at,
      });
    }
    if (line.type !== "assistant") return false;
    yield* emitSubagentThinking(target, line, at);
    const assistantText = textFromClaudeContent(line.message.content);
    if (assistantText.length === 0) return false;
    yield* ctx.ops.emitSubagentConversationMessage({
      nativeItemId: line.uuid,
      threadId: target.childThreadId,
      rootNodeId: target.childRootNodeId,
      role: "assistant",
      text: assistantText,
      ordinal: target.nextOrdinal(),
      now: at,
    });
    return true;
  });

  const followForkedSkillTranscript = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
    shownUuids: Set<string>,
    finish: Deferred.Deferred<void>,
  ) {
    let located: Effect.Success<ReturnType<typeof ctx.ops.findSubagentTranscriptDir>>;
    let cursor = initialWorkflowAgentTranscriptCursor;
    let turnEnded = false;
    const drain = Effect.fnUntraced(function* () {
      if (located === undefined) return;
      const { transcriptDir, configDir } = located;
      for (let drained = false; !drained;) {
        const read = yield* readWorkflowAgentTranscript({
          transcriptDir,
          agentId: taskId,
          cursor,
          ...(configDir === undefined ? {} : { configDir }),
        }).pipe(Effect.option);
        if (Option.isNone(read)) break;
        const advanced = read.value.cursor.offset !== cursor.offset;
        cursor = read.value.cursor;
        // Stopping mid-line would leave a shown line unmarked and repeat it from the stream.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            for (const line of read.value.lines) {
              const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
              const uuid = text(field(line, "uuid"));
              if (subagent === undefined || uuid === undefined || shownUuids.has(uuid)) {
                continue;
              }
              if (
                (yield* projectSubagentTranscriptLine(
                  ctx.ops.subagentProjectionTarget(subagent),
                  line,
                )) &&
                isClaudeTranscriptConversationLine(line) &&
                line.type === "assistant"
              ) {
                const messageId = typeof line.message.id === "string" ? line.message.id : null;
                const reply = textFromClaudeContent(line.message.content);
                subagent.lastAssistantText =
                  messageId !== null && messageId === subagent.lastAssistantMessageId
                    ? `${subagent.lastAssistantText ?? ""}\n${reply}`
                    : reply;
                subagent.lastAssistantMessageId = messageId;
              }
              shownUuids.add(uuid);
              turnEnded = isClaudeTranscriptTurnEnd(line);
            }
          }),
        );
        drained = !read.value.truncated || !advanced;
      }
    });
    while (true) {
      const finishing = yield* Deferred.await(finish).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL,
          orElse: () => Effect.succeed(false),
        }),
      );
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status !== "running") {
        return;
      }
      located ??= yield* ctx.ops.findSubagentTranscriptDir(context, taskId);
      yield* drain();
      if (!finishing) continue;
      // The fork's report is only in its transcript (the stream never sends it) and can land
      // just after the task_notification.
      if (located !== undefined && !turnEnded) {
        yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
        yield* drain();
      }
      return;
    }
  });

  return {
    emitSubagentThinking,
    projectSubagentTranscriptLine,
    followForkedSkillTranscript,
  } satisfies Pick<
    ClaudeOps,
    "emitSubagentThinking" | "projectSubagentTranscriptLine" | "followForkedSkillTranscript"
  >;
}
