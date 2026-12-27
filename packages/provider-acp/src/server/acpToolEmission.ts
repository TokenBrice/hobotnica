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
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  mergeToolCallState,
  toolCallVisibleOutputChanged,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import { unknownRecord } from "./clientPolicy.ts";
import {
  acpMcpToolCallOutput,
  textFromUnknown,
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

const OUTPUT_STORED_PER_CHUNK_CHARS = 16 * 1024;
const OUTPUT_GROWTH_PER_STORE = 1 / 8;

/**
 * Whether a chunk can wait for the row's next stored update. Each update repeats the whole
 * output, so once that is long, only growth by a share of it is stored. The tool's completion and
 * the end of the turn store the rest.
 */
export function holdsOutput(
  context: Pick<ActiveAcpTurn, "heldOutput" | "toolStartedAt">,
  key: string,
  chunkLength: number,
  outputLength: number,
): boolean {
  const held = (context.heldOutput.get(key) ?? 0) + chunkLength;
  const holds =
    context.toolStartedAt.has(key) &&
    outputLength > OUTPUT_STORED_PER_CHUNK_CHARS &&
    held < outputLength * OUTPUT_GROWTH_PER_STORE;
  if (holds) context.heldOutput.set(key, held);
  return holds;
}

export const toolOutputLength = (toolCall: AcpToolCallState): number =>
  textFromUnknown(toolCall.data.rawOutput ?? toolCall.data.content)?.length ?? 0;

/** Cuts streamed text longer than `threshold` to the tail a stored command row keeps. */
export function boundStreamedOutput(
  toolCall: AcpToolCallState,
  threshold: number,
): AcpToolCallState {
  const output = unknownRecord(toolCall.data.rawOutput);
  if (output?.type === "Text" && typeof output.text === "string") {
    if (output.text.length <= threshold) return toolCall;
    const text = output.text.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS);
    return { ...toolCall, data: { ...toolCall.data, rawOutput: { ...output, text } } };
  }
  // Content chunks extend only the last text block. Keep terminal links and other blocks.
  const content = toolCall.data.content;
  if (!Array.isArray(content)) return toolCall;
  const last = unknownRecord(content.at(-1));
  const block = unknownRecord(last?.content);
  if (
    last?.type !== "content" ||
    block?.type !== "text" ||
    typeof block.text !== "string" ||
    block.text.length <= threshold
  ) {
    return toolCall;
  }
  const tail = {
    ...last,
    content: { ...block, text: block.text.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS) },
  };
  return {
    ...toolCall,
    data: { ...toolCall.data, content: [...content.slice(0, -1), tail] },
  };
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
    const next = mergeToolCallState(previous, incoming);
    const merged =
      context.liveCommandRows.get(incoming.toolCallId) === "streaming"
        ? boundStreamedOutput(next, MAX_AGENT_TERMINAL_OUTPUT_CHARS)
        : next;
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
    context.heldOutput.delete(toolCall.toolCallId);
    const status =
      projectedStatus ?? stoppedToolStatus(context, toolCall) ?? toolStatus(toolCall.status);
    const now = yield* DateTime.now;
    const nativeItemId = `${context.nativeThreadId}:tool:${toolCall.toolCallId}`;
    const ordinal = yield* ctx.ops.resolveItemOrdinal(context, nativeItemId);
    const nodeId = ctx.ops.providerNodeId(nativeItemId);
    const turnItemId = ctx.ops.providerTurnItemId(nativeItemId);
    const nativeItemRef = strongNativeRef(driver, toolCall.toolCallId);
    const rowStored = context.toolStartedAt.has(toolCall.toolCallId);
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

    const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
    const rawInputRecord = unknownRecord(toolCall.data.rawInput);
    const rawOutputRecord = unknownRecord(rawOutput);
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
      context.liveCommandRows.delete(toolCall.toolCallId);
      yield* ctx.ops.emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
      yield* ctx.ops.rearmDeferredFinalize(context);
      return;
    } else {
      turnItem = buildAcpStandardToolTurnItem({ base, toolCall, status, title });
    }
    const liveCommand =
      turnItem.type === "command_execution" &&
      (turnItem.status === "running" || turnItem.status === "pending");
    if (liveCommand) context.liveCommandRows.set(toolCall.toolCallId, "stored");
    else context.liveCommandRows.delete(toolCall.toolCallId);
    if (turnItem.type === "command_execution" && turnItem.output === undefined) {
      // Viewers read a settled row without output as "keep the live tail", so say it is empty.
      if (!liveCommand && context.liveOutputSources.has(toolCall.toolCallId)) {
        turnItem = { ...turnItem, output: "" };
      }
    } else if (liveCommand) context.liveOutputSources.set(toolCall.toolCallId, "stored");
    yield* ctx.ops.emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
    // A retained live tail, also one from before the row reopened, would hide the stored output.
    if (
      liveCommand &&
      turnItem.type === "command_execution" &&
      rowStored &&
      (previous?.data.rawOutput !== toolCall.data.rawOutput ||
        previous?.data.content !== toolCall.data.content)
    ) {
      yield* ctx.ops.emitProviderEvent({
        type: "command_output.delta",
        driver,
        threadId: turnItem.threadId,
        itemId: turnItem.id,
        chunk: (turnItem.output ?? "").slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS),
        replace: true,
      });
    }
    yield* ctx.ops.rearmDeferredFinalize(context);
  });

  /* Provider events include streaming deltas; avoid a span for each update. */
  const streamCommandOutput = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    toolCall: AcpToolCallState,
    chunk: string,
    source: string,
  ) {
    const row = context.liveCommandRows.get(toolCall.toolCallId);
    // The final flush may already have passed this row.
    if (row === undefined || context.finalized) return false;
    const snapshot = () =>
      (
        textFromUnknown(toolCall.data.rawOutput) ||
        textFromUnknown(toolCall.data.content) ||
        ""
      ).slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS);
    context.tools.set(toolCall.toolCallId, toolCall);
    context.liveCommandRows.set(toolCall.toolCallId, "streaming");
    const continues =
      row === "streaming" && context.liveOutputSources.get(toolCall.toolCallId) === source;
    context.liveOutputSources.set(toolCall.toolCallId, source);
    yield* ctx.ops.emitProviderEvent({
      type: "command_output.delta",
      driver,
      threadId: context.input.threadId,
      itemId: ctx.ops.providerTurnItemId(`${context.nativeThreadId}:tool:${toolCall.toolCallId}`),
      // The first chunk after a stored update or from another source carries the whole output.
      ...(continues ? { chunk, snapshot } : { chunk: snapshot(), replace: true }),
    });
    yield* ctx.ops.rearmDeferredFinalize(context);
    return true;
  });

  const flushToolOutput = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    for (const subagent of context.subagents.values()) yield* ctx.ops.flushSubagentTools(subagent);
    for (const toolCallId of new Set([
      ...context.liveCommandRows.keys(),
      ...context.heldOutput.keys(),
    ])) {
      // An earlier emission's yield can let another update store this row first.
      const unstored =
        context.liveCommandRows.get(toolCallId) === "streaming" ||
        context.heldOutput.has(toolCallId);
      const tool = context.tools.get(toolCallId);
      if (!unstored || tool === undefined) continue;
      context.toolUpdatesSkipped.set(toolCallId, TOOL_UPDATE_PERSIST_EVERY);
      yield* ctx.cell.emitTool(context, tool);
    }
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
  return { emitNotice, streamCommandOutput, flushToolOutput } satisfies Pick<
    AcpOps,
    "emitNotice" | "streamCommandOutput" | "flushToolOutput"
  >;
}
