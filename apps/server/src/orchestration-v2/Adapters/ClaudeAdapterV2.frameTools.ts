import type { ActiveClaudeTurnContext, ClaudeLiveQueryContext } from "./ClaudeAdapterV2.types.ts";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import {
  claudeTodoSteps,
  CLAUDE_TASK_TOOL_NAMES,
  claudeTaskField,
  readClaudeTaskList,
  applyClaudeTaskTool,
  claudeTaskSteps,
} from "./ClaudeAdapterV2.tasks.ts";
import { rememberClaudeSubagentLaunch } from "./ClaudeAdapterV2.subagent.ts";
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
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { parseClaudeWorkflowRunHandles } from "./claudeWorkflowProgress.ts";
import {
  claudeToolPresentationsFromAssistantMessage,
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultEntriesFromMessage,
} from "./claudeToolProjection.ts";
import { mcpToolPresentation } from "@hobotnica/provider-core/server/mcpToolPresentation";
import { withoutForgedMcpApp } from "./ClaudeAdapterV2.mcp.ts";

export function makeClaudeToolFrames(ctx: ClaudeSessionContext) {
  const { adapterOptions, path, fileSystem } = ctx.adapter;
  const {
    pendingSubagentLaunchesByToolUseId,
    heldProposedPlansByToolUseId,
    taskListsByNativeThread,
  } = ctx.state;

  const startToolCalls = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKMessage,
    toolUses: ReturnType<typeof claudeToolUseBlocksFromAssistantMessage>,
  ) {
    const toolPresentations = claudeToolPresentationsFromAssistantMessage(message);
    for (const toolUse of toolUses) {
      if (message.type === "assistant" && parentToolUseIdFromSdkMessage(message) === null) {
        context.unresolvedToolUseBatches.set(toolUse.id, message.message.id);
      }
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
  });

  const settleToolResults = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    message: SDKMessage,
  ) {
    for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
      // A foreground fork's stream opens with a placeholder result for its own launch call.
      if (parentToolUseIdFromSdkMessage(message) === toolResult.tool_use_id) continue;
      context.unresolvedToolUseBatches.delete(toolResult.tool_use_id);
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
      yield* ctx.ops.settleToolCall({
        context,
        toolCall,
        registry: ctx.ops.toolCallsFor(context, toolCall),
        message,
        toolResult,
        output: toolCall.toolName.startsWith("mcp__") ? withoutForgedMcpApp(output) : output,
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
  });

  return { startToolCalls, settleToolResults };
}
