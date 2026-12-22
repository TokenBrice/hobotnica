import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import type {
  ActiveClaudeTurnContext,
  ActiveClaudeToolCall,
  ActiveClaudeSubagent,
  ClaudeSubagentProjectionTarget,
} from "./ClaudeAdapterV2.types.ts";
import type {
  OrchestrationV2ProviderTurn,
  ThreadId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
  OrchestrationV2PlanStep,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import type { ClaudeToolClassification, ClaudeNativeToolInput } from "./ClaudeAdapterV2.tools.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type {
  ClaudeNativeToolOutput,
  ClaudeToolPresentation,
  ClaudeToolResultContentBlock,
} from "./claudeToolProjection.ts";
import {
  emitItemArtifacts,
  planArtifacts,
  providerItemEnvelope,
  providerItemIds,
  strongNativeRef,
} from "@hobotnica/provider-core/server/itemEnvelope";
import {
  firstStringInputField,
  claudeNativeToolInputValue,
  webSearchPatternsFromClaudeTool,
  webSearchResultsFromClaudeOutput,
  claudeNativeToolOutputValue,
  claudeCommandOutputText,
  claudeFileChangeText,
  claudeNativeToolOutputText,
  commandInputFromClaudeTool,
  fileNameFromClaudeTool,
  WEB_FETCH_SNIPPET_MAX_CHARS,
  classifyClaudeNativeTool,
  claudeToolNonExecutionKind,
  isClaudeToolResultError,
} from "./ClaudeAdapterV2.tools.ts";
import {
  formatSearchToolLabel,
  formatReadToolLabel,
  dynamicToolTitle,
} from "@hobotnica/shared/toolActivity";
import { isWorkspaceImagePreviewPath } from "@hobotnica/shared/filePreview";
import { withoutTrailingHighSurrogate } from "./claudeTurnResult.ts";
import { claudeItemPlacement } from "./ClaudeAdapterV2.turn.ts";
import * as Ref from "effect/Ref";
import { NO_CLAUDE_NATIVE_TOOL_OUTPUT } from "./claudeToolProjection.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

export function makeClaudeTaskOutput(ctx: ClaudeSessionContext) {
  const { taskOutputTails } = ctx.state;

  // Waits for the tail's last read so its output lands before the call settles.
  const stopTaskOutputTail = (toolUseId: string) =>
    Effect.suspend(() => {
      const tail = taskOutputTails.get(toolUseId);
      if (tail === undefined) return Effect.void;
      taskOutputTails.delete(toolUseId);
      return Deferred.succeed(tail.stop, undefined).pipe(
        Effect.andThen(Fiber.await(tail.fiber)),
        Effect.asVoid,
      );
    });

  return { stopTaskOutputTail } satisfies Pick<ClaudeOps, "stopTaskOutputTail">;
}

export function makeClaudeToolArtifacts(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;

  const resolveItemOrdinal = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
    Effect.sync(() => {
      const existing = context.itemOrdinals.get(nativeItemId);
      if (existing !== undefined) {
        return existing;
      }
      const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
      context.itemOrdinals.set(nativeItemId, ordinal);
      return ordinal;
    });

  const providerTurnPayload = (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly status: OrchestrationV2ProviderTurn["status"];
    readonly completedAt: DateTime.Utc | null;
  }): OrchestrationV2ProviderTurn => ({
    id: input.context.providerTurnId,
    providerThreadId: input.context.input.providerThread.id,
    nodeId: input.context.input.rootNodeId,
    runAttemptId: input.context.input.attemptId,
    nativeTurnRef: {
      driver: CLAUDE_PROVIDER,
      nativeId: input.context.nativeMessageCursor ?? input.context.nativeTurnId,
      strength: "weak",
    },
    ordinal: input.context.providerTurnOrdinal,
    status: input.status,
    startedAt: input.context.startedAt,
    completedAt: input.completedAt,
    ...(input.context.executedModel === undefined ? {} : { model: input.context.executedModel }),
  });

  const buildToolCallArtifacts = (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly classification: ClaudeToolClassification;
    readonly toolInput: ClaudeNativeToolInput;
    readonly threadId: ThreadId;
    readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
    readonly ordinal: number;
    readonly output: ClaudeNativeToolOutput;
    readonly status: Extract<
      OrchestrationV2TurnItem["status"],
      "running" | "completed" | "failed" | "interrupted" | "cancelled"
    >;
    readonly startedAt: DateTime.Utc;
    readonly updatedAt: DateTime.Utc;
    readonly presentation: ClaudeToolPresentation | undefined;
    readonly toolNonExecutionKind?: string;
  }) => {
    const completedAt = input.status === "running" ? null : input.updatedAt;
    const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
      driver: CLAUDE_PROVIDER,
      nativeItemId: input.nativeItemId,
    });
    const nativeItemRef = strongNativeRef(CLAUDE_PROVIDER, input.nativeItemId);
    const readPath = ["read", "read file"].includes(input.classification.normalizedName)
      ? firstStringInputField(input.toolInput, ["file_path", "path"])?.trim()
      : undefined;
    const nativeToolInput = claudeNativeToolInputValue(input.toolInput);
    const searchTitle = ["grep", "glob", "ls"].includes(input.classification.normalizedName)
      ? formatSearchToolLabel({
          input:
            nativeToolInput !== null &&
            typeof nativeToolInput === "object" &&
            !Array.isArray(nativeToolInput)
              ? (nativeToolInput as Record<string, unknown>)
              : undefined,
        })
      : undefined;
    const { node, turnItemFields } = providerItemEnvelope({
      placement: {
        threadId: input.threadId,
        runId: input.runId,
        parentNodeId: input.parentNodeId,
        rootNodeId: input.rootNodeId,
        providerThreadId:
          input.runId === null ? null : (input.context?.input.providerThread.id ?? null),
        providerTurnId: input.runId === null ? null : (input.context?.providerTurnId ?? null),
      },
      nodeId,
      turnItemId,
      kind: "tool_call",
      status: input.status,
      nativeItemRef,
      ordinal: input.ordinal,
      startedAt: input.startedAt,
      completedAt,
      updatedAt: input.updatedAt,
      title:
        readPath !== undefined
          ? formatReadToolLabel(readPath)
          : (searchTitle ??
            dynamicToolTitle(input.toolName, nativeToolInput) ??
            input.presentation?.title ??
            null),
    });
    const itemBase = {
      ...turnItemFields,
      ...(input.toolNonExecutionKind === undefined
        ? {}
        : { toolNonExecutionKind: input.toolNonExecutionKind }),
    };
    const viewedImagePath =
      readPath &&
      readPath.length <= 4096 &&
      !/[\r\n]/.test(readPath) &&
      isWorkspaceImagePreviewPath(readPath)
        ? readPath
        : undefined;
    const itemType = input.classification.itemType;
    const webSearchPatterns = webSearchPatternsFromClaudeTool({
      toolInput: input.toolInput,
      output: input.output,
    });
    const webSearchResults = webSearchResultsFromClaudeOutput(input.output);
    const webFetchUrl = firstStringInputField(input.toolInput, ["url"])?.trim();
    const outputValue = claudeNativeToolOutputValue(input.output);
    const outputText =
      itemType === "command_execution"
        ? claudeCommandOutputText(input.output)
        : itemType === "file_change"
          ? claudeFileChangeText(input.output)
          : claudeNativeToolOutputText(input.output);
    const turnItem: OrchestrationV2TurnItem =
      itemType === "command_execution"
        ? {
            ...itemBase,
            type: "command_execution",
            input: commandInputFromClaudeTool(input.toolName, input.toolInput),
            ...(outputText.length === 0 ? {} : { output: outputText }),
          }
        : itemType === "file_change"
          ? {
              ...itemBase,
              type: "file_change",
              fileName: fileNameFromClaudeTool(input.toolName, input.toolInput),
              ...(outputText.length === 0 ? {} : { diffStr: outputText }),
            }
          : itemType === "web_search"
            ? {
                ...itemBase,
                type: "web_search",
                ...(webSearchPatterns.length === 0 ? {} : { patterns: [...webSearchPatterns] }),
                ...(webSearchResults.length > 0
                  ? { results: [...webSearchResults] }
                  : input.classification.normalizedName === "webfetch" &&
                      outputText.trim().length > 0
                    ? {
                        results: [
                          {
                            ...(webFetchUrl === undefined ? {} : { url: webFetchUrl }),
                            snippet: withoutTrailingHighSurrogate(
                              outputText.slice(0, WEB_FETCH_SNIPPET_MAX_CHARS),
                            ),
                          },
                        ],
                      }
                    : {}),
              }
            : {
                ...itemBase,
                type: "dynamic_tool",
                ...(input.presentation?.toolIcon === undefined
                  ? {}
                  : { toolIcon: input.presentation.toolIcon }),
                ...(input.presentation?.toolSource === undefined
                  ? {}
                  : { toolSource: input.presentation.toolSource }),
                toolName: input.toolName,
                ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
                input: claudeNativeToolInputValue(input.toolInput),
                ...(outputValue === undefined ? {} : { output: outputValue }),
              };
    return { node, turnItem };
  };

  const emitToolCallArtifacts = Effect.fnUntraced(function* (artifacts: {
    readonly node: OrchestrationV2ExecutionNode;
    readonly turnItem: OrchestrationV2TurnItem;
  }) {
    yield* emitItemArtifacts(ctx.ops.emitProviderEvent, CLAUDE_PROVIDER, artifacts);
  });

  return {
    resolveItemOrdinal,
    providerTurnPayload,
    buildToolCallArtifacts,
    emitToolCallArtifacts,
  } satisfies Pick<
    ClaudeOps,
    | "resolveItemOrdinal"
    | "providerTurnPayload"
    | "buildToolCallArtifacts"
    | "emitToolCallArtifacts"
  >;
}

export function makeClaudePlanProjection(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;
  const { latestPlanByKind } = ctx.state;

  const emitClaudePlanProjection = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly kind: "todo_list" | "proposed_plan";
    readonly steps?: ReadonlyArray<OrchestrationV2PlanStep>;
    readonly markdown?: string;
  }) {
    const updatedAt = yield* DateTime.now;
    const projectionNativeItemId = `${input.kind}:${input.nativeItemId}`;
    const existingPlanId = input.context.planIds.get(projectionNativeItemId);
    const planId =
      existingPlanId ??
      (yield* idAllocator.allocate.plan({
        threadId: input.context.input.threadId,
        runId: input.context.input.runId,
        driver: CLAUDE_PROVIDER,
      }));
    input.context.planIds.set(projectionNativeItemId, planId);
    const steps = input.steps ?? [];
    const { node, plan, turnItem } = planArtifacts({
      placement: claudeItemPlacement(input.context),
      ids: providerItemIds(idAllocator.derive, {
        driver: CLAUDE_PROVIDER,
        nativeItemId: projectionNativeItemId,
      }),
      planId,
      planStatus:
        input.kind === "todo_list" && steps.every((step) => step.status === "completed")
          ? "completed"
          : "active",
      content:
        input.kind === "todo_list"
          ? { kind: "todo_list", steps }
          : { kind: "proposed_plan", markdown: input.markdown ?? "" },
      completed: true,
      nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, input.nativeItemId),
      ordinal: yield* ctx.ops.resolveItemOrdinal(input.context, projectionNativeItemId),
      startedAt: updatedAt,
      updatedAt,
    });
    const latestPlanKey = `${input.context.input.threadId}:${input.kind}`;
    const previousPlan = (yield* Ref.get(latestPlanByKind)).get(latestPlanKey);
    if (
      previousPlan !== undefined &&
      previousPlan.id !== plan.id &&
      (previousPlan.kind === "todo_list" || previousPlan.status !== "completed")
    ) {
      yield* ctx.ops.emitProviderEvent({
        type: "plan.updated",
        driver: CLAUDE_PROVIDER,
        plan: { ...previousPlan, status: "superseded" },
      });
    }
    yield* emitItemArtifacts(ctx.ops.emitProviderEvent, CLAUDE_PROVIDER, { node, plan, turnItem });
    yield* Ref.update(latestPlanByKind, (current) => {
      const updated = new Map(current);
      updated.set(latestPlanKey, plan);
      return updated;
    });
  });

  return { emitClaudePlanProjection } satisfies Pick<ClaudeOps, "emitClaudePlanProjection">;
}

export function makeClaudeToolStarts(ctx: ClaudeSessionContext) {
  const { subagentToolCalls } = ctx.state;

  const findToolCall = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
    context.toolCalls.get(nativeItemId) ?? subagentToolCalls.get(nativeItemId);

  const toolCallsFor = (context: ActiveClaudeTurnContext, toolCall: ActiveClaudeToolCall) =>
    toolCall.runId === null ? subagentToolCalls : context.toolCalls;

  const ensureToolCallStarted = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly toolInput: ClaudeNativeToolInput;
    readonly parentToolUseId: string | null;
    readonly presentation?: ClaudeToolPresentation | undefined;
  }) {
    const existing = findToolCall(input.context, input.nativeItemId);
    if (existing !== undefined) {
      // Permission callbacks can start calls before assistant frames provide their display name and icon.
      if (input.presentation === undefined || existing.presentation !== undefined) {
        return existing;
      }
      const presented = { ...existing, presentation: input.presentation };
      toolCallsFor(input.context, presented).set(input.nativeItemId, presented);
      const updatedAt = yield* DateTime.now;
      yield* ctx.ops.emitToolCallArtifacts(
        ctx.ops.buildToolCallArtifacts({
          context: input.context,
          nativeItemId: presented.nativeItemId,
          toolName: presented.toolName,
          classification: presented.classification,
          toolInput: presented.input,
          threadId: presented.threadId,
          runId: presented.runId,
          rootNodeId: presented.rootNodeId,
          parentNodeId: presented.parentNodeId,
          ordinal: presented.ordinal,
          output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
          status: "running",
          startedAt: presented.startedAt,
          updatedAt,
          presentation: input.presentation,
        }),
      );
      return presented;
    }
    const subagent =
      input.parentToolUseId === null
        ? undefined
        : yield* ctx.ops.resolveSubagentByToolUseId(input.context, input.parentToolUseId);
    const call = {
      nativeItemId: input.nativeItemId,
      toolName: input.toolName,
      toolInput: input.toolInput,
      presentation: input.presentation,
      startedAt: yield* DateTime.now,
    };
    if (subagent !== undefined) {
      return yield* startSubagentToolCall(subagentProjectionTarget(subagent), call);
    }
    return yield* startToolCall({
      ...call,
      context: input.context,
      threadId: input.context.input.threadId,
      runId: input.context.input.runId,
      rootNodeId: input.context.input.rootNodeId,
      ordinal: yield* ctx.ops.resolveItemOrdinal(input.context, input.nativeItemId),
      registry: input.context.toolCalls,
    });
  });

  const startToolCall = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly toolInput: ClaudeNativeToolInput;
    readonly presentation: ClaudeToolPresentation | undefined;
    readonly threadId: ThreadId;
    readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly ordinal: number;
    readonly startedAt: DateTime.Utc;
    readonly registry: Map<string, ActiveClaudeToolCall>;
  }) {
    const toolCall: ActiveClaudeToolCall = {
      nativeItemId: input.nativeItemId,
      toolName: input.toolName,
      classification: classifyClaudeNativeTool(input.toolName),
      input: input.toolInput,
      threadId: input.threadId,
      runId: input.runId,
      rootNodeId: input.rootNodeId,
      parentNodeId: input.rootNodeId,
      ordinal: input.ordinal,
      startedAt: input.startedAt,
      ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
    };
    input.registry.set(input.nativeItemId, toolCall);
    yield* ctx.ops.emitToolCallArtifacts(
      ctx.ops.buildToolCallArtifacts({
        context: input.context,
        nativeItemId: toolCall.nativeItemId,
        toolName: toolCall.toolName,
        classification: toolCall.classification,
        toolInput: toolCall.input,
        threadId: toolCall.threadId,
        runId: toolCall.runId,
        rootNodeId: toolCall.rootNodeId,
        parentNodeId: toolCall.parentNodeId,
        ordinal: toolCall.ordinal,
        output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
        status: "running",
        startedAt: toolCall.startedAt,
        updatedAt: toolCall.startedAt,
        presentation: input.presentation,
      }),
    );
    return toolCall;
  });

  const subagentProjectionTarget = (
    subagent: ActiveClaudeSubagent,
  ): ClaudeSubagentProjectionTarget => ({
    childThreadId: subagent.childThreadId,
    childRootNodeId: subagent.childRootNodeId,
    nextOrdinal: () => ++subagent.nextChildItemOrdinal,
    toolCalls: subagentToolCalls,
  });

  const startSubagentToolCall = (
    target: ClaudeSubagentProjectionTarget,
    call: {
      readonly nativeItemId: string;
      readonly toolName: string;
      readonly toolInput: ClaudeNativeToolInput;
      readonly presentation: ClaudeToolPresentation | undefined;
      readonly startedAt: DateTime.Utc;
    },
  ) =>
    startToolCall({
      ...call,
      context: null,
      threadId: target.childThreadId,
      runId: null,
      rootNodeId: target.childRootNodeId,
      ordinal: target.nextOrdinal(),
      registry: target.toolCalls,
    });

  return {
    findToolCall,
    toolCallsFor,
    ensureToolCallStarted,
    subagentProjectionTarget,
    startSubagentToolCall,
  } satisfies Pick<
    ClaudeOps,
    | "findToolCall"
    | "toolCallsFor"
    | "ensureToolCallStarted"
    | "subagentProjectionTarget"
    | "startSubagentToolCall"
  >;
}

export function makeClaudeToolSettlement(ctx: ClaudeSessionContext) {
  const { interruptedTurns } = ctx.state;

  const settleToolCall = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly toolCall: ActiveClaudeToolCall;
    readonly registry: Map<string, ActiveClaudeToolCall>;
    readonly message: SDKMessage;
    readonly toolResult: ClaudeToolResultContentBlock;
    readonly output: ClaudeNativeToolOutput;
    readonly completedAt: DateTime.Utc;
  }) {
    const { toolCall } = input;
    const toolNonExecutionKind = claudeToolNonExecutionKind(
      input.message,
      input.toolResult.tool_use_id,
    );
    // Stop denial metadata distinguishes cancelled work from a real error
    // that happens to arrive after the turn was interrupted.
    const stopped =
      toolNonExecutionKind === "user-rejected" &&
      input.context !== null &&
      (yield* Ref.get(interruptedTurns)).has(input.context.providerTurnId);
    yield* ctx.ops.stopTaskOutputTail(toolCall.nativeItemId);
    yield* ctx.ops.emitToolCallArtifacts(
      ctx.ops.buildToolCallArtifacts({
        context: input.context,
        nativeItemId: toolCall.nativeItemId,
        toolName: toolCall.toolName,
        classification: toolCall.classification,
        toolInput: toolCall.input,
        threadId: toolCall.threadId,
        runId: toolCall.runId,
        rootNodeId: toolCall.rootNodeId,
        parentNodeId: toolCall.parentNodeId,
        ordinal: toolCall.ordinal,
        output: input.output,
        status:
          toolNonExecutionKind === "cancelled" || toolNonExecutionKind === "interrupted"
            ? toolNonExecutionKind
            : isClaudeToolResultError(input.toolResult)
              ? stopped
                ? "interrupted"
                : "failed"
              : "completed",
        ...(toolNonExecutionKind === undefined ? {} : { toolNonExecutionKind }),
        startedAt: toolCall.startedAt,
        updatedAt: input.completedAt,
        presentation: toolCall.presentation,
      }),
    );
    input.registry.delete(toolCall.nativeItemId);
  });

  return { settleToolCall } satisfies Pick<ClaudeOps, "settleToolCall">;
}

export function makeClaudeToolShutdown(ctx: ClaudeSessionContext) {
  const { settledTurnByNativeThread, subagentToolCalls } = ctx.state;

  const endToolCalls = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly toolCalls: ReadonlyArray<ActiveClaudeToolCall>;
    readonly status: Extract<
      OrchestrationV2ProviderTurn["status"],
      "interrupted" | "failed" | "cancelled"
    >;
    readonly completedAt: DateTime.Utc;
  }) {
    for (const toolCall of input.toolCalls) {
      yield* ctx.ops.stopTaskOutputTail(toolCall.nativeItemId);
      yield* ctx.ops.emitToolCallArtifacts(
        ctx.ops.buildToolCallArtifacts({
          context: input.context,
          nativeItemId: toolCall.nativeItemId,
          toolName: toolCall.toolName,
          classification: toolCall.classification,
          toolInput: toolCall.input,
          threadId: toolCall.threadId,
          runId: toolCall.runId,
          rootNodeId: toolCall.rootNodeId,
          parentNodeId: toolCall.parentNodeId,
          ordinal: toolCall.ordinal,
          output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
          status: input.status,
          startedAt: toolCall.startedAt,
          updatedAt: input.completedAt,
          presentation: toolCall.presentation,
        }),
      );
    }
  });

  const endSubagentCallsOfClosedQuery = Effect.fnUntraced(function* (
    nativeThreadId: string,
    status: "interrupted" | "failed",
  ) {
    const settled = settledTurnByNativeThread.get(nativeThreadId);
    if (settled === undefined || subagentToolCalls.size === 0) {
      return;
    }
    yield* endToolCalls({
      context: settled,
      toolCalls: [...subagentToolCalls.values()],
      status,
      completedAt: yield* DateTime.now,
    });
    subagentToolCalls.clear();
  });

  return { endToolCalls, endSubagentCallsOfClosedQuery } satisfies Pick<
    ClaudeOps,
    "endToolCalls" | "endSubagentCallsOfClosedQuery"
  >;
}
