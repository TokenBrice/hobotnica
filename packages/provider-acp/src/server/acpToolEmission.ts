import {
  providerItemEnvelope,
  strongNativeRef,
} from "@hobotnica/provider-core/server/itemEnvelope";
import type { OrchestrationV2TurnItem } from "@hobotnica/contracts";
import { HTML_RENDER_TOOL_NAME } from "@hobotnica/shared/htmlRender";
import { resolveHobotnicaMcpToolId } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import {
  compactDynamicToolOutput,
  compactHobotnicaMcpToolOutput,
  htmlRenderFromToolItem,
} from "@hobotnica/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { mcpToolPresentation } from "@hobotnica/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import {
  extractMcpToolCallIdentity,
  mergeToolCallState,
  toolCallVisibleOutputChanged,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import { unknownRecord } from "./clientPolicy.ts";
import {
  acpMcpToolCallOutput,
  textFromUnknown,
  commandExitCode,
  structuredFileChanges,
  acpToolCallDiffPatch,
  resolvedPathInfo,
  toolStatus,
  type ProjectedToolStatus,
  buildAcpStandardToolTurnItem,
} from "./acpToolProjection.ts";
import { completedAtForStatus, nodeStatus } from "./acpAdapterHelpers.ts";
import {
  acpItemPlacement,
  type AcpOps,
  type AcpSessionContext,
  type ActiveAcpTurn,
} from "./acpSession.ts";

export function pathFromToolCall(toolCall: AcpToolCallState): string | undefined {
  return resolvedPathInfo(toolCall)?.path;
}

/**
 * Some agents answer Stop's `session/cancel` by failing the tools and subagents
 * that were running (Kiro: "Tool execution was cancelled by the user."). After
 * Stop, a failure is shown as the interruption it was.
 */
export function stoppedToolStatus(
  turn: Pick<ActiveAcpTurn, "interrupted">,
  tool: AcpToolCallState,
): "interrupted" | undefined {
  return turn.interrupted && tool.status === "failed" ? "interrupted" : undefined;
}

const TOOL_UPDATE_PERSIST_EVERY = 10;

// Agents can resend whole calls while streaming arguments.
export function shouldPersistToolUpdate(
  context: Pick<ActiveAcpTurn, "toolUpdatesSkipped">,
  key: string,
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
  reportedStatus: AcpToolCallState["status"],
): boolean {
  const skipped = context.toolUpdatesSkipped.get(key) ?? 0;
  const persist =
    reportedStatus === "completed" ||
    reportedStatus === "failed" ||
    previous === undefined ||
    previous.status !== next.status ||
    previous.title !== next.title ||
    toolCallVisibleOutputChanged(previous, next) ||
    skipped + 1 >= TOOL_UPDATE_PERSIST_EVERY;
  context.toolUpdatesSkipped.set(key, persist ? 0 : skipped + 1);
  return persist;
}

export function makeAcpToolOutputOps() {
  const toolOutputText = (toolCall: AcpToolCallState): string => {
    if (typeof toolCall.data.rawOutput === "string") {
      return toolCall.data.rawOutput;
    }
    if (typeof (toolCall.data.rawOutput as { text?: unknown } | undefined)?.text === "string") {
      return String((toolCall.data.rawOutput as { text: string }).text);
    }
    return textFromUnknown(toolCall.data.rawOutput) ?? "";
  };

  const setToolOutputText = (toolCall: AcpToolCallState, text: string): AcpToolCallState => ({
    ...toolCall,
    data: {
      ...toolCall.data,
      rawOutput: {
        type: "Text",
        text,
      },
    },
  });

  const appendToolOutputText = (
    toolCall: AcpToolCallState,
    appendOutput: string,
  ): AcpToolCallState => {
    if (appendOutput.length === 0) return toolCall;
    return setToolOutputText(toolCall, `${toolOutputText(toolCall)}${appendOutput}`);
  };

  const isMonitorEndNoticeText = (text: string): boolean =>
    /Monitor\s+["']?[0-9a-f-]{8,}/i.test(text) && /ended/i.test(text);
  return {
    toolOutputText,
    setToolOutputText,
    appendToolOutputText,
    isMonitorEndNoticeText,
  } satisfies Pick<
    AcpOps,
    "toolOutputText" | "setToolOutputText" | "appendToolOutputText" | "isMonitorEndNoticeText"
  >;
}

export function makeAcpToolEmissionOps(ctx: AcpSessionContext) {
  const { flavor, driver, mcpSessions } = ctx.adapter;
  const {
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    contextUsageBySessionId,
  } = ctx.state;

  ctx.cell.emitTool = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
  ) {
    if (context.assistant.current?.sourceMessageId == null)
      yield* ctx.ops.closeTextStream(context, "assistant");
    if (context.reasoning.current?.sourceMessageId == null)
      yield* ctx.ops.closeTextStream(context, "reasoning");
    yield* ctx.ops.closeTextStream(context, "user");
    const previous = context.tools.get(incoming.toolCallId);
    const merged = mergeToolCallState(previous, incoming);
    const normalized = flavor.normalizeToolCall?.(merged) ?? merged;
    const backgroundTaskId = flavor.extractBackgroundTaskId?.(normalized);
    const backgroundCommandTaskId =
      flavor.isBackgroundCommandTool?.(normalized) === true
        ? backgroundTaskId
        : previous?.backgroundCommandTaskId;
    if (
      backgroundCommandTaskId !== undefined &&
      !context.backgroundCommands.has(backgroundCommandTaskId)
    ) {
      context.backgroundCommands.set(backgroundCommandTaskId, null);
    }
    const completion =
      context.promptSettled && backgroundCommandTaskId !== undefined
        ? (context.backgroundCommands.get(backgroundCommandTaskId) ?? undefined)
        : undefined;
    // Preserve hydrated output; only a replayed start ACK needs its output restored.
    const toolCall =
      completion === undefined
        ? normalized
        : {
            ...(backgroundTaskId === undefined || completion.output === undefined
              ? normalized
              : ctx.ops.setToolOutputText(normalized, completion.output)),
            status: completion.status,
          };
    context.tools.set(
      toolCall.toolCallId,
      backgroundCommandTaskId === undefined ? toolCall : { ...toolCall, backgroundCommandTaskId },
    );
    if (backgroundTaskId !== undefined) {
      context.toolCallIdsByBackgroundTaskId.set(backgroundTaskId, toolCall.toolCallId);
      if (flavor.isPersistentBackgroundTool?.(toolCall) === true) {
        context.persistentBackgroundTaskIds.add(backgroundTaskId);
      }
      const backgroundStatus = projectedStatus ?? toolStatus(toolCall.status);
      yield* ctx.ops.setBackgroundTaskRunning(
        backgroundTaskId,
        backgroundStatus === "pending" || backgroundStatus === "running",
      );
      if (
        !context.promptSettled &&
        backgroundStatus !== "pending" &&
        backgroundStatus !== "running"
      ) {
        yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
          new Set(current).add(backgroundTaskId),
        );
        yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
          if (!current.has(backgroundTaskId)) return current;
          const next = new Set(current);
          next.delete(backgroundTaskId);
          return next;
        });
      }
    }

    const backgroundCompletions =
      projectedStatus === undefined
        ? (flavor.extractBackgroundTaskCompletion?.(toolCall) ?? [])
        : [];
    let hydratedRegisteredMonitor = false;
    for (const backgroundCompletion of backgroundCompletions) {
      yield* ctx.ops.applyBackgroundTaskMutationRunning(backgroundCompletion);
      if (backgroundCompletion.status !== "running") {
        yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
          new Set(current).add(backgroundCompletion.taskId),
        );
        yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
          if (!current.has(backgroundCompletion.taskId)) return current;
          const next = new Set(current);
          next.delete(backgroundCompletion.taskId);
          return next;
        });
      }
      if (backgroundCompletion.status !== "running") {
        context.awaitingBackgroundHydration.delete(backgroundCompletion.taskId);
      }
      const owner = context.toolCallIdsByBackgroundTaskId.has(backgroundCompletion.taskId)
        ? context
        : ((yield* ctx.ops.detachedBackgroundCommandTurn(backgroundCompletion.taskId)) ?? context);
      const targetToolCallId = owner.toolCallIdsByBackgroundTaskId.get(backgroundCompletion.taskId);
      if (targetToolCallId !== undefined) {
        hydratedRegisteredMonitor = true;
      }
      const target = targetToolCallId !== undefined ? owner.tools.get(targetToolCallId) : undefined;
      if (target !== undefined && target.toolCallId !== toolCall.toolCallId) {
        const nextStatus =
          backgroundCompletion.status === "running"
            ? ("inProgress" as const)
            : backgroundCompletion.status === "failed"
              ? ("failed" as const)
              : ("completed" as const);
        const hydrated =
          backgroundCompletion.appendOutput.length > 0
            ? ctx.ops.isMonitorEndNoticeText(ctx.ops.toolOutputText(target)) ||
              ctx.ops.toolOutputText(target).trim().length === 0
              ? ctx.ops.setToolOutputText(
                  { ...target, status: nextStatus },
                  backgroundCompletion.appendOutput,
                )
              : ctx.ops.appendToolOutputText(
                  { ...target, status: nextStatus },
                  backgroundCompletion.appendOutput,
                )
            : { ...target, status: nextStatus };
        // BackgroundTaskStarted normalization can reopen this row, so keep the
        // completion for settlement when no task_completed recorded one.
        if (
          backgroundCompletion.status !== "running" &&
          owner.backgroundCommands.get(backgroundCompletion.taskId) === null
        ) {
          owner.backgroundCommands.set(backgroundCompletion.taskId, {
            status: backgroundCompletion.status,
            output: ctx.ops.toolOutputText(hydrated),
          });
        }
        yield* ctx.cell.emitTool(owner, hydrated);
      }
    }

    // Monitor TaskOutput resembles subagent hydration; do not invent a subagent.
    const subagentUpdate = hydratedRegisteredMonitor
      ? undefined
      : ctx.ops.extractSubagentUpdate(toolCall);
    if (subagentUpdate !== undefined) {
      yield* ctx.ops.emitSubagent(
        context,
        projectedStatus === "interrupted" && subagentUpdate.status === "failed"
          ? { ...subagentUpdate, status: "interrupted" }
          : subagentUpdate,
      );
      if (subagentUpdate.suppressNormalTool !== false) {
        yield* ctx.ops.rearmDeferredFinalize(context);
        return;
      }
    }
    if (
      projectedStatus === undefined &&
      !shouldPersistToolUpdate(context, toolCall.toolCallId, previous, toolCall, merged.status)
    ) {
      yield* ctx.ops.rearmDeferredFinalize(context);
      return;
    }
    const status =
      projectedStatus ?? stoppedToolStatus(context, toolCall) ?? toolStatus(toolCall.status);
    const now = yield* DateTime.now;
    const nativeItemId = `${context.nativeThreadId}:tool:${toolCall.toolCallId}`;
    const ordinal = yield* ctx.ops.resolveItemOrdinal(context, nativeItemId);
    const nodeId = ctx.ops.providerNodeId(nativeItemId);
    const turnItemId = ctx.ops.providerTurnItemId(nativeItemId);
    const nativeItemRef = strongNativeRef(driver, toolCall.toolCallId);
    const startedAt = context.toolStartedAt.get(toolCall.toolCallId) ?? now;
    context.toolStartedAt.set(toolCall.toolCallId, startedAt);
    const completedAt = completedAtForStatus(status, now);
    const title = toolCall.title ?? null;
    const { node, turnItemFields: base } = providerItemEnvelope({
      placement: acpItemPlacement(context),
      nodeId,
      turnItemId,
      kind: "tool_call",
      status,
      nodeStatus: nodeStatus(status),
      countsForRun: true,
      nativeItemRef,
      ordinal,
      startedAt,
      completedAt,
      updatedAt: now,
      title,
    });
    yield* ctx.ops.emitProviderEvent({ type: "node.updated", driver, node });

    const rawInput = toolCall.data.rawInput;
    const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
    const changes = structuredFileChanges(toolCall);
    const path = changes[0]?.path ?? pathFromToolCall(toolCall);
    const diffText = acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
    const rawInputRecord = unknownRecord(rawInput);
    const inputVariant =
      typeof rawInputRecord?.variant === "string"
        ? rawInputRecord.variant.trim().toLowerCase()
        : "";
    const rawOutputRecord = unknownRecord(rawOutput);
    const outputCommand =
      typeof rawOutputRecord?.command === "string" && rawOutputRecord.command.trim().length > 0
        ? rawOutputRecord.command.trim()
        : undefined;
    const monitorCommand =
      (typeof rawInputRecord?.command === "string" && rawInputRecord.command.trim().length > 0
        ? rawInputRecord.command.trim()
        : undefined) ?? outputCommand;
    const outputIsBashResult =
      typeof rawOutputRecord?.type === "string" &&
      rawOutputRecord.type.trim().toLowerCase() === "bash" &&
      commandExitCode(rawOutput) !== undefined;
    const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
    const mcpIdentity = extractMcpToolCallIdentity(toolCall, {
      embeddedTerminalCommands: ctx.ops.embeddedTerminalCommands(
        context.nativeThreadId,
        toolCall.toolCallId,
      ),
    });
    let turnItem: OrchestrationV2TurnItem;
    if (toolCall.toolCallId.startsWith("acp-compaction:")) {
      const summary =
        (status === "failed" ? textFromUnknown(toolCall.data.compactionError) : undefined) ||
        textFromUnknown(rawOutput);
      turnItem = {
        ...base,
        type: "compaction",
        driver,
        ...(summary === undefined ? {} : { summary }),
        ...(context.contextUsage?.usedTokens === undefined
          ? {}
          : { beforeTokenCount: context.contextUsage.usedTokens }),
      };
      if (status === "completed") {
        context.contextUsage = null;
        yield* Ref.update(contextUsageBySessionId, (current) => {
          const updated = new Map(current);
          updated.delete(context.nativeThreadId);
          return updated;
        });
        // A completion projected at turn end must not swallow the agent's later real one.
        yield* ctx.ops.markSessionCompacted(
          context.nativeThreadId,
          projectedStatus === undefined
            ? toolCall.toolCallId.slice("acp-compaction:".length)
            : undefined,
        );
      }
    } else if (mcpIdentity !== undefined) {
      const toolName = `${mcpIdentity.server}.${mcpIdentity.tool}`;
      const input =
        mcpIdentity.input ?? unknownRecord(rawInputRecord?.arguments) ?? rawInputRecord ?? {};
      let output = rawOutput === undefined ? undefined : acpMcpToolCallOutput(rawOutput);
      const resolvedT3Tool = resolveHobotnicaMcpToolId(toolName);
      const isHtmlRender = resolvedT3Tool === HTML_RENDER_TOOL_NAME;
      const isError =
        compactDynamicToolOutput(output)?.isError === true ||
        compactDynamicToolOutput(rawOutputRecord?.result)?.isError === true;
      const callInputKey =
        resolvedT3Tool !== null && !isHtmlRender
          ? `${toolCall.toolCallId}\0${resolvedT3Tool}\0${McpProviderSessions.hashToolInput(input)}`
          : undefined;
      if (
        status === "completed" &&
        resolvedT3Tool !== null &&
        callInputKey !== undefined &&
        isError
      ) {
        // Unwrapping `{ result: { isError: true, content/structuredContent } }` drops the
        // error flag (and diagnostic content when structuredContent is also present);
        // preserve the diagnostic error envelope and remember it across summary replays.
        const rawResult = unknownRecord(rawOutputRecord?.result);
        if (compactDynamicToolOutput(output)?.isError !== true) {
          output =
            rawResult !== undefined && compactDynamicToolOutput(rawResult)?.isError === true
              ? rawResult
              : output === undefined
                ? { isError: true }
                : Array.isArray(output)
                  ? { isError: true, content: output }
                  : typeof output === "object" && output !== null
                    ? { ...(output as Record<string, unknown>), isError: true }
                    : { isError: true, content: [{ type: "text", text: String(output) }] };
        }
        context.blockedInputRecoveryKeys.add(callInputKey);
        context.claimedToolResults.set(callInputKey, output);
      }
      if (resolvedT3Tool !== null && (status === "failed" || (status === "completed" && isError))) {
        // A failed call may have completed on T3's MCP server before the provider lost its result.
        if (isHtmlRender) {
          if (previous?.status !== "failed" && previous?.status !== "completed") {
            yield* mcpSessions.takeHtmlRender(
              context.input.threadId,
              input,
              htmlRenderFromToolItem({ toolName, output }),
            );
          }
        } else if (callInputKey !== undefined) {
          const reportedError = compactHobotnicaMcpToolOutput(resolvedT3Tool, output);
          context.blockedInputRecoveryKeys.add(callInputKey);
          // Only drain when the failed call reported an explicit output to match;
          // a bare failure without output must not consume a sibling's cached record.
          if (!context.drainedToolResultKeys.has(callInputKey) && reportedError !== undefined) {
            const drained = yield* mcpSessions.takeToolResult(
              context.input.threadId,
              resolvedT3Tool,
              input,
              reportedError,
            );
            if (drained !== undefined) {
              context.drainedToolResultKeys.add(callInputKey);
            }
          }
        }
      }
      if (status === "completed" && isHtmlRender && !isError) {
        const reportedPage = htmlRenderFromToolItem({ toolName, output });
        // Antigravity replaces MCP results with summaries, including on repeated completions.
        const previousPage = htmlRenderFromToolItem({
          toolName,
          output: acpMcpToolCallOutput(previous?.data.rawOutput ?? previous?.data.content),
        });
        const page = reportedPage
          ? yield* mcpSessions.takeHtmlRender(context.input.threadId, input, reportedPage)
          : (previousPage ?? (yield* mcpSessions.takeHtmlRender(context.input.threadId, input)));
        if (reportedPage === undefined && page !== undefined) {
          output = { htmlRender: page };
          context.tools.set(toolCall.toolCallId, {
            ...toolCall,
            data: { ...toolCall.data, rawOutput: output },
          });
        }
      }
      if (
        status === "completed" &&
        resolvedT3Tool !== null &&
        callInputKey !== undefined &&
        !isError
      ) {
        const reportedOutput = compactHobotnicaMcpToolOutput(resolvedT3Tool, output);
        // ACP runtimes may omit or summarize MCP results, including across repeated or
        // interleaved in_progress updates. Claims are keyed by (callId, tool, inputHash).
        const claimedOutput = context.claimedToolResults.get(callInputKey);
        if (reportedOutput !== undefined) {
          context.claimedToolResults.set(callInputKey, reportedOutput);
          if (!context.drainedToolResultKeys.has(callInputKey)) {
            const drained = yield* mcpSessions.takeToolResult(
              context.input.threadId,
              resolvedT3Tool,
              input,
              reportedOutput,
            );
            if (drained !== undefined) {
              context.drainedToolResultKeys.add(callInputKey);
            }
          }
        } else {
          let recoveredOutput = claimedOutput;
          if (
            recoveredOutput === undefined &&
            projectedStatus === undefined &&
            !context.blockedInputRecoveryKeys.has(callInputKey) &&
            !context.attemptedInputRecoveryKeys.has(callInputKey)
          ) {
            context.attemptedInputRecoveryKeys.add(callInputKey);
            recoveredOutput = yield* mcpSessions.takeToolResult(
              context.input.threadId,
              resolvedT3Tool,
              input,
              undefined,
            );
            if (recoveredOutput !== undefined) {
              context.drainedToolResultKeys.add(callInputKey);
            }
          }
          if (recoveredOutput !== undefined) {
            context.claimedToolResults.set(callInputKey, recoveredOutput);
            output = recoveredOutput;
          }
        }
      }
      turnItem = {
        ...base,
        title: null,
        ...mcpToolPresentation({
          serverName: mcpIdentity.server,
          toolName: mcpIdentity.tool,
          source: unknownRecord((unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta)
            ?.source,
        }),
        type: "dynamic_tool",
        toolName,
        input,
        ...(output === undefined ? {} : { output }),
      };
      yield* ctx.ops.emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
      yield* ctx.ops.rearmDeferredFinalize(context);
      return;
    } else {
      turnItem = buildAcpStandardToolTurnItem({
        base,
        toolCall,
        status,
        title,
        rawInput,
        rawInputRecord,
        rawOutput,
        changes,
        path,
        diffText,
        monitorCommand,
        projectAsCommandExecution,
        inputVariant,
      });
    }
    yield* ctx.ops.emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
    yield* ctx.ops.rearmDeferredFinalize(context);
  });

  /**
   * Notices have no id; each is its own item, numbered by the turn's item count.
   * A notice is not conversation content, so an open message keeps streaming across it.
   */
  const emitNotice = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    notice: { readonly title: string; readonly description?: string },
  ) {
    const nativeItemId = `${context.nativeTurnId}:notice:${context.itemOrdinals.size}`;
    const now = yield* DateTime.now;
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: ctx.ops.providerTurnItemId(nativeItemId),
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
        parentItemId: null,
        ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
        type: "system_notice",
        status: "completed",
        title: notice.title,
        message:
          notice.description === undefined
            ? notice.title
            : `${notice.title}\n\n${notice.description}`,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
  });
  return { emitNotice } satisfies Pick<AcpOps, "emitNotice">;
}
