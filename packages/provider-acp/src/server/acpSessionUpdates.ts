import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  acpContentBlockDisplayText,
  embeddedTerminalIdsFromSessionUpdate,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import { acpChangedPathsOfToolCall, mergeAcpChangedPaths } from "./clientPolicy.ts";
import { textFromUnknown } from "./acpToolProjection.ts";
import { boundStreamedOutput, holdsOutput, toolOutputLength } from "./acpToolEmission.ts";
import { appendToolContentText, acpSubagentStatusIsTerminal } from "./acpAdapterHelpers.ts";
import {
  acpRootSessionUpdateIngestsOutput,
  acpCarryoverTerminalShouldClearContinuation,
  acpIsProviderContinuationMessage,
  acpPostSettleContinuationOfferEvidence,
} from "./acpPostSettle.ts";
import type { AcpOps, AcpSessionContext } from "./acpSession.ts";

export function makeAcpSteerInjectionOps(ctx: AcpSessionContext) {
  const { steerInjections } = ctx.state;

  const steerInjection = (steerId: string) => {
    const existing = steerInjections.get(steerId);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<void>();
    steerInjections.set(steerId, created);
    return created;
  };
  return { steerInjection } satisfies Pick<AcpOps, "steerInjection">;
}

export function makeAcpSessionUpdateOps(ctx: AcpSessionContext) {
  const { flavor } = ctx.adapter;
  const {
    activeTurn,
    wakeBuffer,
    contextUsageBySessionId,
    nativeMetadataBySessionId,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    suppressPostSettleMonitorPrompt,
    stoppedRunQuarantine,
    interruptedToolCallIds,
    carryoverSubagents,
    activeSessionId,
    continuationRequested,
    advertisedCommandNames,
  } = ctx.state;

  const isInterruptedToolUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    const tracked = yield* Ref.get(interruptedToolCallIds);
    if (
      tracked === null ||
      tracked.sessionId !== notification.sessionId ||
      !tracked.ids.has(update.toolCallId)
    ) {
      return false;
    }
    // An unfinished tool_call reuses the id for a new tool, whose completion may wake.
    if (
      update.sessionUpdate === "tool_call" &&
      !acpPostSettleContinuationOfferEvidence(notification, flavor)
    ) {
      // A stopped run's own tail is not a reuse; its end can still arrive in the next run.
      if (yield* Ref.get(stoppedRunQuarantine)) return false;
      const ids = new Set(tracked.ids);
      ids.delete(update.toolCallId);
      yield* Ref.set(interruptedToolCallIds, { ...tracked, ids });
      return false;
    }
    return true;
  });

  const handleSessionUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    const context = yield* Ref.get(activeTurn);
    const update = notification.update;
    yield* ctx.ops.projectExtractedContextUsage(notification, true);
    if (yield* ctx.ops.projectAgentTerminalUpdate(notification, context)) return;
    if (yield* ctx.ops.projectDetachedBackgroundCommand(notification, context)) return;
    if (
      (yield* isInterruptedToolUpdate(notification)) &&
      // Without idle wakes, an idle session only records the update in its history.
      (context !== null || ctx.cell.postSettleContinuationEnabled)
    ) {
      return;
    }
    if (flavor.replyEndsWithUsageUpdate === true) {
      if (context === null) {
        // A reply can end before its continuation run starts; replay its end with its output.
        if (update.sessionUpdate === "usage_update" && (yield* Ref.get(wakeBuffer)).length > 0) {
          yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
        }
      } else if (context.nativeThreadId === notification.sessionId) {
        if (update.sessionUpdate === "usage_update") {
          context.replyOpen = false;
          yield* ctx.ops.reconcileSubagents(context, context.promptSettled ? "settlement" : "wake");
          yield* ctx.ops.rearmDeferredFinalize(context);
        } else if (acpRootSessionUpdateIngestsOutput(notification)) {
          if (!context.replyOpen && context.promptSettled)
            yield* ctx.ops.reconcileSubagents(context, "wake");
          context.replyOpen = true;
        }
      }
    }
    if (update.sessionUpdate === "usage_update" || update.sessionUpdate === "session_info_update") {
      const stateEvent = parseSessionUpdateEvent(notification).events.find(
        (event) => event._tag === "UsageUpdated" || event._tag === "SessionInfoUpdated",
      );
      if (stateEvent === undefined) return;
      if (stateEvent._tag === "UsageUpdated") {
        yield* Ref.update(contextUsageBySessionId, (current) =>
          new Map(current).set(notification.sessionId, stateEvent.usage),
        );
        if (context?.nativeThreadId === notification.sessionId) {
          context.contextUsage = stateEvent.usage;
        }
      } else {
        const metadata = yield* Ref.modify(nativeMetadataBySessionId, (current) => {
          const merged = {
            ...current.get(notification.sessionId),
            ...stateEvent.metadata,
          };
          return [merged, new Map(current).set(notification.sessionId, merged)] as const;
        });
        if (context?.nativeThreadId === notification.sessionId) {
          context.nativeMetadata = metadata;
        }
      }
      yield* ctx.ops.publishProviderThreadState(notification.sessionId, context);
      return;
    }
    if (
      context?.finalized === true &&
      (yield* ctx.cell.applyFinalizedActiveTurnSubagentTerminal(context, notification))
    ) {
      return;
    }
    if (
      context !== null &&
      context.finalized &&
      (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size > 0 &&
      (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk")
    ) {
      yield* Ref.set(suppressPostSettleMonitorPrompt, true);
      return;
    }
    if (
      context !== null &&
      (yield* Ref.get(suppressPostSettleMonitorPrompt)) &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk")
    ) {
      return;
    }
    if (
      context?.finalized === true &&
      update.sessionUpdate === "user_message_chunk" &&
      update.content.type === "text"
    ) {
      const mutations = flavor.extractBackgroundToolMutation?.(update.content.text) ?? [];
      for (const mutation of mutations) {
        yield* ctx.ops.applyLateBackgroundMutation(notification.sessionId, mutation);
      }
      return;
    }
    if (context === null) {
      if (yield* Ref.get(stoppedRunQuarantine)) {
        return;
      }
      const bufferOutcome = yield* ctx.ops.bufferPostSettleWake(notification);
      // Completed roots retain subscribers and can project terminals now; interrupted roots may lack runId ownership.
      const carryover = yield* Ref.get(carryoverSubagents);
      const rootTerminalCanStillProject =
        carryover !== null &&
        carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
        carryover.projectsLateTerminals;
      const projectCarryover = rootTerminalCanStillProject;
      let carryoverTerminalized = false;
      if (
        flavor.extractSubagentUpdate !== undefined &&
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
      ) {
        for (const event of parseSessionUpdateEvent(notification).events) {
          if (event._tag !== "ToolCallUpdated") continue;
          const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
          const subagentUpdate = ctx.ops.extractSubagentUpdate(toolCall);
          if (subagentUpdate === undefined) continue;
          if (!acpSubagentStatusIsTerminal(subagentUpdate.status)) {
            continue;
          }
          if (
            yield* ctx.ops.updateCarryoverSubagentStatus(
              subagentUpdate.nativeTaskId,
              subagentUpdate.status,
              subagentUpdate.result,
              { project: projectCarryover },
            )
          ) {
            carryoverTerminalized = true;
          }
          if (
            subagentUpdate.childSessionId !== null &&
            (yield* ctx.ops.updateCarryoverSubagentStatus(
              subagentUpdate.childSessionId,
              subagentUpdate.status,
              subagentUpdate.result,
              { project: projectCarryover },
            ))
          ) {
            carryoverTerminalized = true;
          }
        }
      }
      if (
        update.sessionUpdate === "user_message_chunk" &&
        update.content.type === "text" &&
        flavor.extractSubagentEndNotice !== undefined
      ) {
        const notice = flavor.extractSubagentEndNotice(update.content.text);
        if (
          notice !== undefined &&
          (yield* ctx.ops.updateCarryoverSubagentStatus(
            notice.childSessionId,
            notice.status,
            undefined,
            {
              project: projectCarryover,
            },
          ))
        ) {
          carryoverTerminalized = true;
        }
      }
      const continuationOffered = bufferOutcome.offerContinuation
        ? yield* ctx.ops.offerContinuationRun(notification.sessionId)
        : false;
      const wakeOutcome = { ...bufferOutcome, continuationOffered };
      if (carryoverTerminalized && !wakeOutcome.buffered) {
        if (
          acpCarryoverTerminalShouldClearContinuation({
            continuationOffered: wakeOutcome.continuationOffered,
            wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
          })
        ) {
          yield* Ref.set(continuationRequested, false);
        }
        return;
      }
      if (wakeOutcome.stopProcessing) {
        return;
      }
      yield* ctx.ops.recordLoadedHistory(notification, true);
      return;
    }
    if (context.finalized) return;
    const rootSessionId = yield* Ref.get(activeSessionId);
    if (notification.sessionId !== rootSessionId) {
      if (context.finalized) return;
      if (flavor.extractSubagentUpdate === undefined) return;
      const subagent = context.subagentsBySessionId.get(notification.sessionId);
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        if (subagent === undefined) return;
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        for (const event of parseSessionUpdateEvent(notification).events) {
          if (event._tag !== "ToolCallUpdated") continue;
          const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
          const subagentUpdate = ctx.ops.extractSubagentUpdate(toolCall);
          if (subagentUpdate !== undefined) {
            if (
              subagentUpdate.nativeTaskId === nativeTaskId ||
              subagentUpdate.childSessionId === notification.sessionId
            ) {
              yield* ctx.ops.emitSubagent(context, subagentUpdate);
            }
            continue;
          }
          yield* ctx.ops.projectSubagentTool(
            subagent,
            notification.sessionId,
            toolCall,
            undefined,
            context,
          );
        }
        return;
      }
      if (update.sessionUpdate === "tool_call_content_chunk") {
        if (subagent !== undefined)
          yield* ctx.ops.projectSubagentTool(
            subagent,
            notification.sessionId,
            update,
            undefined,
            context,
          );
        return;
      }
      const isDisplayableAssistantUpdate =
        (update.sessionUpdate === "agent_message_chunk" &&
          acpContentBlockDisplayText(update.content) !== undefined) ||
        (update.sessionUpdate === "agent_message" && update.content !== undefined);
      if (!isDisplayableAssistantUpdate) {
        return;
      }
      if (subagent !== undefined) {
        yield* ctx.ops.projectSubagentNotification(subagent, notification, context);
        return;
      }
      const buffered = context.pendingSubagentNotifications.get(notification.sessionId) ?? [];
      buffered.push(notification);
      context.pendingSubagentNotifications.set(notification.sessionId, buffered);
      return;
    }
    // The activeSessionId yield may let idle/prompt settlement finalize this context.
    if (context.finalized) return;
    if (
      context.promptSettled &&
      !acpIsProviderContinuationMessage(context.input.message) &&
      flavor.isProviderWakeNotification?.(notification) === true
    ) {
      if (ctx.ops.hasDeferredBackgroundWork(context)) {
        yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
        return;
      }
      yield* ctx.ops.finalizeTurn(context, context.promptSettledStatus ?? "completed");
      const wake = yield* ctx.ops.bufferPostSettleWake(notification);
      if (wake.offerContinuation) {
        yield* ctx.ops.offerContinuationRun(notification.sessionId);
      }
      return;
    }
    if (
      update.sessionUpdate !== "tool_call_update" &&
      update.sessionUpdate !== "plan" &&
      update.sessionUpdate !== "plan_update" &&
      update.sessionUpdate !== "plan_removed" &&
      acpRootSessionUpdateIngestsOutput(notification)
    ) {
      yield* ctx.ops.emitProviderRetry(context, "completed");
    }
    if (
      context.outgoingPrompt !== undefined &&
      (update.sessionUpdate === "user_message" || update.sessionUpdate === "user_message_chunk")
    ) {
      // ACP v2 prompt acknowledgments lack a messageId; correlate one full echo by content.
      if (
        context.consumedPromptMessageId === undefined &&
        update.sessionUpdate === "user_message" &&
        Equal.equals(update.content, context.outgoingPrompt)
      ) {
        context.consumedPromptMessageId = update.messageId;
      }
      if (
        context.consumedPromptMessageId !== undefined &&
        context.consumedPromptMessageId === update.messageId
      )
        return;
    }
    switch (update.sessionUpdate) {
      case "state_update": {
        const toolCallId = `${context.nativeTurnId}:requires-action`;
        const existing = context.tools.get(toolCallId);
        if (update.state === "requires_action") {
          yield* ctx.cell.emitTool(context, {
            toolCallId,
            kind: "other",
            title: "Action required",
            status: "requiresAction",
            data: { state: "requires_action" },
          });
        } else if (existing?.status === "requiresAction") {
          yield* ctx.cell.emitTool(context, {
            ...existing,
            status: "completed",
            data: { ...existing.data, state: update.state },
          });
        }
        break;
      }
      case "agent_message_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          const startsNewAssistantSegment = context.assistant.current === null;
          if (context.pendingInjectedReport.size > 0) {
            const reportedTaskIds = [...context.pendingInjectedReport];
            context.pendingInjectedReport.clear();
            yield* ctx.ops.clearMidTurnUnreportedTaskIds(reportedTaskIds);
          } else if (
            startsNewAssistantSegment &&
            context.promptSettled &&
            (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0
          ) {
            context.earlyInjectedReportObserved = true;
          }
          yield* ctx.ops.appendText(context, "assistant", text, update.messageId);
        }
        break;
      }
      case "agent_thought_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          yield* ctx.ops.appendText(context, "reasoning", text, update.messageId);
        }
        break;
      }
      case "user_message":
      case "agent_message":
      case "agent_thought": {
        if (update.content === undefined) break;
        const text = (update.content ?? [])
          .flatMap((content) => {
            const display = acpContentBlockDisplayText(content);
            return display === undefined ? [] : [display];
          })
          .join("\n");
        yield* ctx.ops.replaceText(
          context,
          update.sessionUpdate === "user_message"
            ? "user"
            : update.sessionUpdate === "agent_message"
              ? "assistant"
              : "reasoning",
          text,
          update.messageId,
        );
        break;
      }
      case "tool_call_content_chunk": {
        const text =
          update.content.type === "content"
            ? acpContentBlockDisplayText(update.content.content)
            : update.content.type === "diff"
              ? "changes" in update.content
                ? update.content.patch?.text
                : update.content.newText
              : undefined;
        // A diff chunk names files the call changes; the tracked call keeps them for policy.
        const chunkPaths = acpChangedPathsOfToolCall({ content: [update.content] });
        const namesPaths = chunkPaths === "unknown" || chunkPaths.length > 0;
        if (text !== undefined || namesPaths) {
          const stored: AcpToolCallState = context.tools.get(update.toolCallId) ?? {
            toolCallId: update.toolCallId,
            status: "inProgress" as const,
            data: { toolCallId: update.toolCallId },
          };
          const previous = namesPaths
            ? {
                ...stored,
                changedPaths: mergeAcpChangedPaths(stored.changedPaths, chunkPaths),
              }
            : stored;
          // Text chunks extend the content list so a later content replacement still shows.
          const next =
            text === undefined
              ? previous
              : update.content.type === "content" && previous.data.rawOutput === undefined
                ? {
                    ...previous,
                    data: {
                      ...previous.data,
                      content: appendToolContentText(previous.data.content, text),
                    },
                  }
                : previous.data.rawOutput === undefined
                  ? ctx.ops.setToolOutputText(
                      previous,
                      `${textFromUnknown(previous.data.content) ?? ""}${text}`,
                    )
                  : ctx.ops.appendToolOutputText(previous, text);
          if (text === undefined || namesPaths) {
            yield* ctx.cell.emitTool(context, next);
          } else if (
            // Unlike terminal chunks, content chunks have no upstream buffer limit.
            // Leave space between trims to avoid copying the tail on every append.
            yield* ctx.ops.streamCommandOutput(
              context,
              boundStreamedOutput(next, 2 * MAX_AGENT_TERMINAL_OUTPUT_CHARS),
              text,
              "content",
            )
          ) {
            break;
          } else if (
            !context.finalized &&
            holdsOutput(context, next.toolCallId, text.length, toolOutputLength(next))
          ) {
            context.tools.set(next.toolCallId, next);
          } else {
            yield* ctx.cell.emitTool(context, next);
          }
        }
        break;
      }
      case "compaction_summary_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          const toolCallId = `acp-compaction:${update.compactionId}`;
          const previous = context.tools.get(toolCallId) ?? {
            toolCallId,
            kind: "think",
            title: "Compact context",
            status: "inProgress" as const,
            data: { toolCallId },
          };
          yield* ctx.cell.emitTool(context, ctx.ops.appendToolOutputText(previous, text));
        }
        break;
      }
      case "user_message_chunk": {
        if (update.content.type === "text" && flavor.extractBackgroundToolMutation) {
          const mutations = flavor.extractBackgroundToolMutation(update.content.text);
          const terminalTaskIds = mutations
            .filter((mutation) => mutation.status !== "running")
            .map((mutation) => mutation.taskId);
          const reportArrivedBeforeNotice =
            context.earlyInjectedReportObserved && terminalTaskIds.length > 0;
          if (reportArrivedBeforeNotice) {
            context.earlyInjectedReportObserved = false;
            yield* ctx.ops.clearMidTurnUnreportedTaskIds(terminalTaskIds);
          }
          for (const mutation of mutations) {
            const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
            const previous = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
            if (previous !== undefined) {
              let nextStatus =
                mutation.status === "running"
                  ? ("inProgress" as const)
                  : mutation.status === "failed"
                    ? ("failed" as const)
                    : ("completed" as const);
              if (nextStatus !== "inProgress") {
                yield* ctx.ops.markAwaitingBackgroundHydration(context, mutation.taskId);
                nextStatus = "inProgress";
              }
              yield* ctx.cell.emitTool(
                context,
                ctx.ops.appendToolOutputText(
                  { ...previous, status: nextStatus },
                  mutation.appendOutput,
                ),
              );
            }
            yield* ctx.ops.applyBackgroundTaskMutationRunning(mutation);
            if (mutation.status !== "running" && !reportArrivedBeforeNotice) {
              yield* ctx.ops.markPendingInjectedReport(context, mutation.taskId);
            }
          }
        }
        if (update.content.type === "text" && flavor.extractSubagentEndNotice) {
          const notice = flavor.extractSubagentEndNotice(update.content.text);
          const subagent =
            notice !== undefined
              ? context.subagentsBySessionId.get(notice.childSessionId)
              : undefined;
          if (
            notice !== undefined &&
            subagent !== undefined &&
            (subagent.task.status === "running" || subagent.task.status === "pending")
          ) {
            // Agents may answer without hydrating output; finish the subagent so deferred finalize can close.
            yield* ctx.ops.emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status: notice.status,
              childSessionId: notice.childSessionId,
              result: null,
              suppressNormalTool: true,
            });
          }
        }
        break;
      }
      default: {
        const parsed = parseSessionUpdateEvent(notification);
        for (const event of parsed.events) {
          if (event._tag === "ToolCallUpdated") {
            yield* ctx.cell.emitTool(context, event.toolCall);
          } else if (event._tag === "PlanUpdated") {
            yield* ctx.ops.emitPlan(context, event.payload, update.sessionUpdate !== "plan");
          } else if (event._tag === "NoticeReceived") {
            yield* ctx.ops.emitNotice(context, event);
          } else if (event._tag === "UnknownUpdate") {
            yield* ctx.cell.emitTool(context, {
              toolCallId: `${context.nativeTurnId}:unsupported:${event.updateType}`,
              kind: "other",
              title: `Unsupported ACP update: ${event.updateType}`,
              status: "completed",
              data: { updateType: event.updateType },
            });
          }
        }
      }
    }
    yield* ctx.ops.rearmDeferredFinalize(context);
  });

  const projectAcpRuntimeSessionUpdateEffect =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(
      function* (rawNotification: EffectAcpSchema.SessionNotification) {
        // Replayed history feeds snapshots only; it must not drive live turn or wake state.
        if (sessionUpdateIsReplay(rawNotification)) {
          yield* ctx.ops.projectExtractedContextUsage(rawNotification, false);
          yield* ctx.ops.recordLoadedHistory(rawNotification, false);
          return;
        }
        yield* ctx.ops.notePromptProgress(rawNotification);
        const injectedSteerId = flavor.steering?.injectedSteerId?.(rawNotification);
        if (injectedSteerId !== undefined) {
          yield* Deferred.succeed(ctx.ops.steerInjection(injectedSteerId), undefined);
        }
        const embedded = embeddedTerminalIdsFromSessionUpdate(rawNotification);
        if (embedded !== undefined) {
          ctx.ops.rememberEmbeddedTerminals({
            ...embedded,
            sessionId: rawNotification.sessionId,
          });
        }
        if (rawNotification.update.sessionUpdate === "available_commands_update") {
          const sessionId = rawNotification.sessionId;
          const advertisedCommands = rawNotification.update.availableCommands;
          yield* SubscriptionRef.update(advertisedCommandNames, (current) => {
            const updated = new Map(current);
            updated.set(
              sessionId,
              new Set(advertisedCommands.map((command) => command.name.trim().toLowerCase())),
            );
            return updated;
          });
          yield* flavor.onAvailableCommandsUpdate?.(advertisedCommands) ?? Effect.void;
        }
        if (
          rawNotification.update.sessionUpdate === "config_option_update" ||
          rawNotification.update.sessionUpdate === "current_mode_update"
        ) {
          yield* ctx.ops.publishSessionConfiguration(ctx.cell.runtime);
        }
        // Turn projection misses compactions that finish while idle or after settlement.
        if (
          rawNotification.update.sessionUpdate === "compaction_update" &&
          rawNotification.update.status === "completed"
        ) {
          yield* ctx.ops.reportSessionCompacted(
            rawNotification.sessionId,
            rawNotification.update.compactionId,
          );
        }
        yield* handleSessionUpdate(rawNotification);
        // A tool keeps the clock paused through projection of its terminal update.
        if (
          rawNotification.update.sessionUpdate === "tool_call" ||
          rawNotification.update.sessionUpdate === "tool_call_update"
        ) {
          yield* ctx.ops.notePromptProgress(rawNotification);
        }
      },
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed to project an ACP session update",
            cause,
          }),
      ),
    );
  const projectAcpRuntimeSessionUpdate = (
    handlerGeneration: number,
    rawNotification: EffectAcpSchema.SessionNotification,
  ) =>
    ctx.ops
      .runRuntimeCallbackAtGeneration(
        handlerGeneration,
        projectAcpRuntimeSessionUpdateEffect(rawNotification),
      )
      .pipe(Effect.asVoid);
  return {
    handleSessionUpdate,
    projectAcpRuntimeSessionUpdateEffect,
    projectAcpRuntimeSessionUpdate,
  } satisfies Pick<
    AcpOps,
    | "handleSessionUpdate"
    | "projectAcpRuntimeSessionUpdateEffect"
    | "projectAcpRuntimeSessionUpdate"
  >;
}
