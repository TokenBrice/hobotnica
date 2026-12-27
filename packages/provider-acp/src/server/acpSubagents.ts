import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  ModelSelection,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";
import { mcpToolPresentation } from "@hobotnica/provider-core/server/mcpToolPresentation";
import {
  acpContentBlockDisplayText,
  extractMcpToolCallIdentity,
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import { unknownRecord } from "./clientPolicy.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@hobotnica/provider-core/server/subagentProjection";
import {
  acpMcpToolCallOutput,
  toolStatus,
  type ProjectedToolStatus,
  buildAcpStandardToolTurnItem,
} from "./acpToolProjection.ts";
import {
  acpSubagentStatusBlocksTurnSettlement,
  appendToolContentText,
  completedAtForStatus,
  acpSubagentTranscriptEntryFingerprint,
  acpSubagentStatusIsTerminal,
  nativeSubagentModelSelection,
  makeProviderThread,
} from "./acpAdapterHelpers.ts";
import type {
  AcpSubagentTranscriptEntry,
  AcpSubagentExecutedModel,
  AcpSubagentTranscript,
  AcpAdapterV2SubagentUpdate,
} from "./acpAdapter.types.ts";
import type {
  AcpOps,
  AcpSessionContext,
  AcpCarryoverSubagents,
  ActiveAcpSubagent,
  ActiveAcpTurn,
} from "./acpSession.ts";

import {
  holdsOutput,
  shouldPersistToolUpdate,
  stoppedToolStatus,
  toolOutputLength,
} from "./acpToolEmission.ts";

// Subagent messages are stored as finished, so they skip the server's paragraph
// throttle and every snapshot is persisted. Match that throttle's 400 ms cadence.
const ACP_SUBAGENT_TEXT_FLUSH_INTERVAL: Duration.Input = "400 millis";

const ACP_SUBAGENT_TRANSCRIPT_POLL_MS = [1_000, 2_000, 5_000] as const;

// A subagent can report idle to its parent before its transcript records the closing reply.
const ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS = [
  500, 1_000, 1_500, 2_000, 2_000, 3_000, 4_000, 5_000, 5_000, 6_000,
] as const;

// Every child's transcript ends in a reply, so no closing reply is still to come.
function subagentTranscriptRepliesSettled(subagent: ActiveAcpSubagent): boolean {
  const kinds = [...subagent.lastTranscriptEntryKinds.values()];
  return kinds.length > 0 && kinds.every((kind) => kind === "assistant_message");
}

/** How a child's still-open tools end when the child does. */
function endedChildToolStatus(
  status: OrchestrationV2Subagent["status"],
): "completed" | "failed" | "interrupted" {
  if (status === "completed" || status === "idle") return "completed";
  return status === "failed" ? "failed" : "interrupted";
}

const toolIsOpen = (tool: AcpToolCallState | undefined): boolean => {
  const status = toolStatus(tool?.status);
  return status === "running" || status === "pending" || status === "waiting";
};

export function acpSubagentHasPendingBackgroundWork(subagent: ActiveAcpSubagent): boolean {
  return (
    acpSubagentStatusBlocksTurnSettlement(subagent.task.status) || !subagent.terminalStatusProjected
  );
}

export function makeAcpSubagentExtractionOps(ctx: AcpSessionContext) {
  const { flavor } = ctx.adapter;

  const extractSubagentUpdate = (tool: AcpToolCallState) => flavor.extractSubagentUpdate?.(tool);
  return { extractSubagentUpdate } satisfies Pick<AcpOps, "extractSubagentUpdate">;
}

export function makeAcpSubagentOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { driver, flavor, idAllocator } = ctx.adapter;
  const {
    sessionScope,
    runtimeCallbackPermit,
    textEmissionPermit,
    activeSessionId,
    activeTurn,
    carryoverSubagents,
    trailingTranscriptDrains,
    providerThreadByNativeSessionId,
  } = ctx.state;

  const resolveSubagentChildOrdinal = (subagent: ActiveAcpSubagent, nativeItemId: string) => {
    const existing = subagent.childItemOrdinals.get(nativeItemId);
    if (existing !== undefined) return existing;
    const ordinal = subagent.nextChildOrdinal++;
    subagent.childItemOrdinals.set(nativeItemId, ordinal);
    return ordinal;
  };

  const emitSubagentAssistant = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    text: string,
    mode: "append" | "replace" = "append",
    messageId?: string | null,
  ) {
    if (text.length === 0 && mode === "append") return;
    const nativeItemId = `${subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id}:message:${messageId ?? "result"}`;
    const previous = subagent.assistantMessages.get(nativeItemId);
    const messageText = mode === "replace" ? text : `${previous ?? ""}${text}`;
    subagent.assistantMessages.set(nativeItemId, messageText);
    subagent.assistantText = messageText;
    if (mode === "append" && previous !== undefined) {
      if (subagent.pendingAssistantMessages.has(nativeItemId)) return;
      subagent.pendingAssistantMessages.add(nativeItemId);
      yield* writeSubagentAssistant(subagent, nativeItemId, true).pipe(
        Effect.delay(ACP_SUBAGENT_TEXT_FLUSH_INTERVAL),
        Effect.forkIn(sessionScope),
      );
      return;
    }
    subagent.pendingAssistantMessages.delete(nativeItemId);
    yield* writeSubagentAssistant(subagent, nativeItemId, false);
  });

  // Reads the pending set under the permit, so it also waits for a write in progress.
  const flushPendingSubagentAssistant = (subagent: ActiveAcpSubagent) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...subagent.pendingAssistantMessages],
        (nativeItemId) => writeSubagentAssistantUnlocked(subagent, nativeItemId, true),
        { discard: true },
      ),
    );

  const flushSubagentAssistant = (subagent: ActiveAcpSubagent) =>
    textEmissionPermit.withPermit(flushPendingSubagentAssistant(subagent));

  const writeSubagentAssistant = (
    subagent: ActiveAcpSubagent,
    nativeItemId: string,
    onlyIfPending: boolean,
  ) =>
    textEmissionPermit.withPermit(
      writeSubagentAssistantUnlocked(subagent, nativeItemId, onlyIfPending),
    );

  const writeSubagentAssistantUnlocked = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    nativeItemId: string,
    onlyIfPending: boolean,
  ) {
    if (onlyIfPending && !subagent.pendingAssistantMessages.delete(nativeItemId)) return;
    const text = subagent.assistantMessages.get(nativeItemId);
    if (text === undefined) return;
    const now = yield* DateTime.now;
    const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
    const artifacts = makeSubagentConversationArtifacts({
      messageId: ctx.ops.providerMessageId(nativeItemId),
      turnItemId: ctx.ops.providerTurnItemId(nativeItemId),
      threadId: subagent.childThreadId,
      rootNodeId: subagent.childRootNodeId,
      providerThreadId: subagent.task.providerThreadId,
      providerTurnId: null,
      nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
      role: "assistant",
      text,
      ordinal,
      now,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "message.updated",
      driver,
      message: artifacts.message,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: artifacts.turnItem,
    });
  });

  const projectSubagentNotification = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    notification: EffectAcpSchema.SessionNotification,
    owner: ActiveAcpTurn,
  ) {
    const update = notification.update;
    if (update.sessionUpdate === "agent_message_chunk") {
      const text = acpContentBlockDisplayText(update.content);
      if (text !== undefined) {
        yield* emitSubagentAssistant(subagent, text, "append", update.messageId);
      }
    } else if (update.sessionUpdate === "tool_call_content_chunk") {
      yield* projectSubagentTool(subagent, notification.sessionId, update, undefined, owner);
    } else if (update.sessionUpdate === "agent_message") {
      if (update.content === undefined) return;
      const text = (update.content ?? [])
        .flatMap((content) => {
          const display = acpContentBlockDisplayText(content);
          return display === undefined ? [] : [display];
        })
        .join("\n");
      yield* emitSubagentAssistant(subagent, text, "replace", update.messageId);
    }
  });

  const projectSubagentTool = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    sessionId: string,
    toolCall:
      | AcpToolCallState
      | Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "tool_call_content_chunk" }>,
    projectedStatus?: ProjectedToolStatus,
    owner?: ActiveAcpTurn,
  ) {
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const key =
      sessionId === subagent.childSessionId
        ? `${nativeTaskId}:tool:${toolCall.toolCallId}`
        : `${nativeTaskId}:session:${sessionId}:tool:${toolCall.toolCallId}`;
    const context = subagent.toolState;
    const rootSessionId = yield* Ref.get(activeSessionId);
    subagent.toolSessionIds.set(key, sessionId);
    const previous = context.tools.get(key);
    let chunkLength = 0;
    if ("sessionUpdate" in toolCall) {
      if (toolCall.content.type !== "content") return;
      const text = acpContentBlockDisplayText(toolCall.content.content);
      if (text === undefined || text.length === 0) return;
      chunkLength = text.length;
      toolCall = {
        toolCallId: toolCall.toolCallId,
        data: { content: appendToolContentText(previous?.data.content, text) },
      };
    }
    let merged = mergeToolCallState(previous, toolCall);
    // An ended child never reports these tools again, and an open one keeps its run ingesting.
    if (
      projectedStatus === undefined &&
      toolIsOpen(merged) &&
      acpSubagentStatusIsTerminal(subagent.task.status)
    ) {
      if (previous?.status !== undefined && !toolIsOpen(previous)) {
        merged = { ...merged, status: previous.status };
      } else {
        projectedStatus = endedChildToolStatus(subagent.task.status);
        merged = { ...merged, status: projectedStatus === "completed" ? "completed" : "failed" };
      }
    }
    projectedStatus ??= owner === undefined ? undefined : stoppedToolStatus(owner, merged);
    if (merged.status !== "failed") subagent.interruptedToolIds.delete(key);
    if (projectedStatus === "interrupted") subagent.interruptedToolIds.add(key);
    if (merged.status === "failed" && subagent.interruptedToolIds.has(key))
      projectedStatus = "interrupted";
    context.tools.set(key, merged);
    if (
      projectedStatus === undefined &&
      ((chunkLength > 0 &&
        owner?.finalized !== true &&
        !acpSubagentStatusIsTerminal(subagent.task.status) &&
        holdsOutput(context, key, chunkLength, toolOutputLength(merged))) ||
        !shouldPersistToolUpdate(context, key, previous, merged, merged.status))
    )
      return;
    context.heldOutput.delete(key);
    const mcpIdentity = extractMcpToolCallIdentity(merged, {
      embeddedTerminalCommands: [
        ...ctx.ops.embeddedTerminalCommands(sessionId, toolCall.toolCallId),
        ...(rootSessionId === null
          ? []
          : ctx.ops.embeddedTerminalCommands(rootSessionId, toolCall.toolCallId)),
      ],
    });
    const now = yield* DateTime.now;
    const status = projectedStatus ?? toolStatus(merged.status);
    const startedAt = context.toolStartedAt.get(key) ?? now;
    context.toolStartedAt.set(key, startedAt);
    const ordinal = resolveSubagentChildOrdinal(subagent, key);
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: ctx.ops.providerTurnItemId(key),
        threadId: subagent.childThreadId,
        runId: null,
        nodeId: subagent.childRootNodeId,
        providerThreadId: subagent.task.providerThreadId,
        providerTurnId: null,
        nativeItemRef: strongNativeRef(driver, key),
        parentItemId: null,
        ordinal,
        status,
        title: merged.title ?? merged.kind ?? "Tool",
        startedAt,
        completedAt: completedAtForStatus(status, now),
        updatedAt: now,
        type: "dynamic_tool",
        ...(mcpIdentity === undefined
          ? {}
          : mcpToolPresentation({
              serverName: mcpIdentity.server,
              toolName: mcpIdentity.tool,
              source: unknownRecord(
                (
                  unknownRecord(unknownRecord(merged.data.rawOutput)?.result) ??
                  unknownRecord(merged.data.rawOutput)
                )?._meta,
              )?.source,
            })),
        toolName:
          mcpIdentity === undefined
            ? (merged.title ?? merged.kind ?? "Tool")
            : `${mcpIdentity.server}.${mcpIdentity.tool}`,
        input: mcpIdentity?.input ?? merged.data.rawInput ?? null,
        output: merged.data.rawOutput ?? merged.data.content ?? null,
      },
    });
  });

  const flushSubagentTools = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
    for (const key of Array.from(subagent.toolState.heldOutput.keys())) {
      if (!subagent.toolState.heldOutput.has(key)) continue;
      const tool = subagent.toolState.tools.get(key);
      const sessionId = subagent.toolSessionIds.get(key);
      if (tool !== undefined && sessionId !== undefined)
        yield* projectSubagentTool(subagent, sessionId, tool, toolStatus(tool.status));
    }
  });

  const terminalizeSubagentTools = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: "completed" | "failed" | "interrupted" = "interrupted",
  ) {
    for (const [key, tool] of subagent.toolState.tools) {
      if (!toolIsOpen(tool)) continue;
      const sessionId = subagent.toolSessionIds.get(key);
      if (sessionId !== undefined)
        yield* projectSubagentTool(
          subagent,
          sessionId,
          { ...tool, status: status === "completed" ? "completed" : "failed" },
          status,
        );
    }
  });

  const projectSubagentTranscriptEntry = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    entry: AcpSubagentTranscriptEntry,
  ) {
    const fingerprint = acpSubagentTranscriptEntryFingerprint(entry);
    if (subagent.transcriptEntryFingerprints.get(entry.itemId) === fingerprint) {
      return false;
    }
    subagent.transcriptEntryFingerprints.set(entry.itemId, fingerprint);
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const nativeItemId = `${subagent.rootSessionId}:${nativeTaskId}:transcript:${entry.itemId}`;
    const now = yield* DateTime.now;
    const startedAt = subagent.transcriptStartedAt.get(entry.itemId) ?? entry.createdAt ?? now;
    subagent.transcriptStartedAt.set(entry.itemId, startedAt);
    const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
    const nativeItemRef = strongNativeRef(driver, nativeItemId);

    switch (entry.kind) {
      case "reasoning": {
        if (entry.status === "running") {
          subagent.transcriptOpenEntries.set(entry.itemId, entry);
        } else {
          subagent.transcriptOpenEntries.delete(entry.itemId);
        }
        yield* ctx.ops.emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: ctx.ops.providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            runId: null,
            nodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: entry.status,
            title: entry.title ?? "Thinking",
            startedAt,
            completedAt: entry.status === "completed" ? now : null,
            updatedAt: now,
            type: "reasoning",
            text: entry.text,
            streaming: entry.status === "running",
          },
        });
        return true;
      }
      case "assistant_message": {
        const artifacts = makeSubagentConversationArtifacts({
          messageId: ctx.ops.providerMessageId(nativeItemId),
          turnItemId: ctx.ops.providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          rootNodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
          role: "assistant",
          text: entry.text,
          ordinal,
          now: entry.createdAt ?? now,
        });
        subagent.assistantMessages.set(nativeItemId, entry.text);
        subagent.assistantText = entry.text;
        yield* ctx.ops.emitProviderEvent({
          type: "message.updated",
          driver,
          message: artifacts.message,
        });
        yield* ctx.ops.emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: artifacts.turnItem,
        });
        return true;
      }
      case "user_message": {
        const artifacts = makeSubagentConversationArtifacts({
          senderThreadId: subagent.task.threadId,
          messageId: ctx.ops.providerMessageId(nativeItemId),
          turnItemId: ctx.ops.providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          rootNodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
          role: "user",
          text: entry.text,
          ordinal,
          now: entry.createdAt ?? now,
        });
        yield* ctx.ops.emitProviderEvent({
          type: "message.updated",
          driver,
          message: artifacts.message,
        });
        yield* ctx.ops.emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: artifacts.turnItem,
        });
        return true;
      }
      case "error": {
        yield* ctx.ops.emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: ctx.ops.providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            runId: null,
            nodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "failed",
            title: null,
            startedAt,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: makeProviderFailure({
              class: "provider_error",
              message: entry.message,
            }),
          },
        });
        return true;
      }
      case "tool": {
        const toolCall = entry.toolCall;
        const status = entry.projectedStatus ?? toolStatus(toolCall.status);
        if (status === "running" || status === "pending" || status === "waiting") {
          subagent.transcriptOpenEntries.set(entry.itemId, entry);
        } else {
          subagent.transcriptOpenEntries.delete(entry.itemId);
        }
        const completedAt = completedAtForStatus(status, now);
        const title = toolCall.title ?? null;
        const base = {
          id: ctx.ops.providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          runId: null,
          nodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal,
          status,
          title,
          startedAt,
          completedAt,
          updatedAt: now,
        } as const;
        const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
        const rawInputRecord = unknownRecord(toolCall.data.rawInput);
        const rawOutputRecord = unknownRecord(rawOutput);
        const mcpIdentity = extractMcpToolCallIdentity(toolCall);
        const turnItem: OrchestrationV2TurnItem =
          mcpIdentity !== undefined
            ? {
                ...base,
                ...mcpToolPresentation({
                  serverName: mcpIdentity.server,
                  toolName: mcpIdentity.tool,
                  source: unknownRecord(
                    (unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta,
                  )?.source,
                }),
                type: "dynamic_tool",
                toolName: `${mcpIdentity.server}.${mcpIdentity.tool}`,
                input:
                  mcpIdentity.input ??
                  unknownRecord(rawInputRecord?.arguments) ??
                  rawInputRecord ??
                  {},
                ...(rawOutput === undefined ? {} : { output: acpMcpToolCallOutput(rawOutput) }),
              }
            : buildAcpStandardToolTurnItem({ base, toolCall, status, title });
        yield* ctx.ops.emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
        return true;
      }
    }
  });

  const subagentSiblings = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
    const selfNativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const active = yield* Ref.get(activeTurn);
    const carryover = yield* Ref.get(carryoverSubagents);
    const pool = [...(active?.subagents.values() ?? []), ...(carryover?.subagents ?? [])];
    const seen = new Set<string>([selfNativeId]);
    const siblings: Array<{
      readonly nativeTaskId: string;
      readonly title: string | null;
      readonly prompt: string;
    }> = [];
    for (const candidate of pool) {
      if (candidate.rootSessionId !== subagent.rootSessionId) continue;
      const nativeTaskId = candidate.task.nativeTaskRef?.nativeId ?? String(candidate.task.id);
      if (seen.has(nativeTaskId)) continue;
      seen.add(nativeTaskId);
      siblings.push({
        nativeTaskId,
        title: candidate.task.title,
        prompt: candidate.task.prompt,
      });
    }
    return siblings;
  });

  // The ingestor moves the child thread to the subagent's model selection.
  const recordSubagentExecutedModel = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    executed: AcpSubagentExecutedModel | null,
  ) {
    const modelSelection: ModelSelection =
      executed === null
        ? subagent.launchModelSelection
        : {
            instanceId: subagent.task.providerInstanceId,
            model: executed.model,
            ...(executed.options === undefined || executed.options.length === 0
              ? {}
              : { options: executed.options }),
          };
    // Never labeled, so a disagreement has nothing to take back.
    if (executed === null && subagent.task.executedModel === undefined) return;
    if (
      executed !== null &&
      subagent.task.executedModel === executed.model &&
      subagent.task.modelSelection !== undefined &&
      modelSelectionsEqual(subagent.task.modelSelection, modelSelection)
    ) {
      return;
    }
    const { executedModel: _retracted, ...task } = subagent.task;
    const now = yield* DateTime.now;
    subagent.task = {
      ...task,
      ...(executed === null ? {} : { executedModel: executed.model }),
      modelSelection,
      updatedAt: now,
    };
    // A terminal status not yet projected goes out with emitSubagent, after its trailing drain starts.
    if (acpSubagentStatusIsTerminal(subagent.task.status) && !subagent.terminalStatusProjected) {
      return;
    }
    yield* ctx.ops.emitProviderEvent({ type: "subagent.updated", driver, subagent: subagent.task });
  });

  const drainSubagentTranscript = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    finalize: boolean,
  ) {
    const readTranscript = flavor.readSubagentTranscript;
    if (readTranscript === undefined) return { changed: false, settled: false };
    return yield* subagent.transcriptDrainPermit.withPermit(
      Effect.gen(function* () {
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        const siblings = yield* subagentSiblings(subagent);
        const transcript = yield* readTranscript({
          sessionId: subagent.rootSessionId,
          nativeTaskId,
          childSessionId: subagent.childSessionId,
          launch: { title: subagent.task.title, prompt: subagent.task.prompt },
          siblings,
          finalize,
          configOptions: yield* ctx.cell.runtime.getConfigOptions,
          executedModels: subagent.transcriptExecutedModels,
        }).pipe(Effect.catchCause(() => Effect.succeed<AcpSubagentTranscript>({ entries: [] })));
        const { entries } = transcript;
        let changed = false;
        const seenIds = new Set<string>();
        for (const entry of entries) {
          seenIds.add(entry.itemId);
          if (yield* projectSubagentTranscriptEntry(subagent, entry)) {
            changed = true;
          }
        }
        if (entries.length > 0) {
          for (const entry of entries) {
            subagent.lastTranscriptEntryKinds.set(entry.childKey ?? "", entry.kind);
          }
        }
        if (transcript.executedModels !== undefined) {
          subagent.transcriptExecutedModels = transcript.executedModels;
        }
        if (transcript.executedModel !== undefined) {
          yield* recordSubagentExecutedModel(subagent, transcript.executedModel);
        }
        if (finalize && subagent.transcriptOpenEntries.size > 0) {
          // Settle open entries that scrolled out of the transcript tail cap before finishing.
          for (const [itemId, openEntry] of subagent.transcriptOpenEntries) {
            if (seenIds.has(itemId)) continue;
            const settled: AcpSubagentTranscriptEntry =
              openEntry.kind === "reasoning"
                ? { ...openEntry, status: "completed" }
                : openEntry.kind === "tool"
                  ? {
                      ...openEntry,
                      toolCall: { ...openEntry.toolCall, status: "failed" },
                      projectedStatus: "interrupted",
                    }
                  : openEntry;
            if (yield* projectSubagentTranscriptEntry(subagent, settled)) {
              changed = true;
            }
            subagent.transcriptOpenEntries.delete(itemId);
          }
        }
        return { changed, settled: transcript.settled === true };
      }),
    );
  });

  const stopSubagentTranscriptFollower = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
    const stop = subagent.transcriptFollowerStop;
    if (stop !== undefined) {
      yield* Deferred.succeed(stop, undefined).pipe(Effect.ignore);
    }
    const trailingStop = subagent.transcriptTrailingDrainStop;
    if (trailingStop !== undefined) {
      yield* Deferred.succeed(trailingStop, undefined).pipe(Effect.ignore);
    }
  });

  // Starts before the terminal status is emitted, so the run never sees it without this drain pending.
  const startSubagentTrailingTranscriptDrain = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
  ) {
    if (
      flavor.readSubagentTranscript === undefined ||
      subagent.transcriptTrailingDrainStop !== undefined ||
      (status !== "idle" && status !== "completed") ||
      subagentTranscriptRepliesSettled(subagent)
    ) {
      return;
    }
    trailingTranscriptDrains.add(subagent);
    const stop = yield* Deferred.make<void>();
    subagent.transcriptTrailingDrainStop = stop;
    yield* Effect.gen(function* () {
      for (const pollMs of ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS) {
        const stopped = yield* Deferred.await(stop).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: Duration.millis(pollMs),
            orElse: () => Effect.succeed(false),
          }),
        );
        if (stopped) break;
        if (subagent.task.status !== "idle" && subagent.task.status !== "completed") break;
        const { changed } = yield* drainSubagentTranscript(subagent, true);
        if (subagent.transcriptTrailingDrainStop !== stop) break;
        if (changed && subagent.task.result === null && subagent.assistantText.length > 0) {
          const now = yield* DateTime.now;
          subagent.task = {
            ...subagent.task,
            result: subagent.assistantText,
            updatedAt: now,
          };
          yield* ctx.ops.emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
          });
        }
        if (subagentTranscriptRepliesSettled(subagent)) break;
      }
    }).pipe(
      Effect.ignoreCause,
      // Re-emitting the settled subagent makes the run re-check its pending work.
      Effect.ensuring(
        Effect.suspend(() => {
          if (subagent.transcriptTrailingDrainStop !== stop) return Effect.void;
          trailingTranscriptDrains.delete(subagent);
          return ctx.ops.emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
          });
        }).pipe(Effect.ignoreCause),
      ),
      Effect.forkIn(sessionScope),
    );
  });

  const startSubagentTranscriptFollower = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
  ): Effect.fn.Return<void> {
    if (
      flavor.readSubagentTranscript === undefined ||
      subagent.transcriptFollowerStop !== undefined
    ) {
      return;
    }
    const stop = yield* Deferred.make<void>();
    subagent.transcriptFollowerStop = stop;
    yield* Effect.gen(function* () {
      let idleStep = 0;
      while (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
        const { changed, settled } = yield* drainSubagentTranscript(subagent, false);
        if (settled && acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
          yield* runtimeCallbackPermit.withPermit(
            Effect.gen(function* () {
              if (
                subagent.transcriptFollowerStop !== stop ||
                !acpSubagentStatusBlocksTurnSettlement(subagent.task.status)
              )
                return;
              const nativeTaskId =
                subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
              const context = yield* Ref.get(activeTurn);
              if (
                context !== null &&
                !context.finalized &&
                context.subagents.get(nativeTaskId) === subagent
              ) {
                yield* ctx.ops.emitSubagent(context, {
                  nativeTaskId,
                  prompt: subagent.task.prompt,
                  title: subagent.task.title,
                  model: subagent.task.model,
                  status: "idle",
                  childSessionId: subagent.childSessionId,
                  result: null,
                });
                yield* ctx.ops.rearmDeferredFinalize(context);
                return;
              }
              const carryover = yield* Ref.get(carryoverSubagents);
              if (
                carryover !== null &&
                carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
                carryover.subagents.includes(subagent)
              ) {
                yield* ctx.ops.updateCarryoverSubagentStatus(nativeTaskId, "idle", null, {
                  project: carryover.projectsLateTerminals,
                });
              }
            }),
          );
          if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) break;
        }
        idleStep = changed ? 0 : Math.min(idleStep + 1, ACP_SUBAGENT_TRANSCRIPT_POLL_MS.length - 1);
        if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) break;
        const pollMs = ACP_SUBAGENT_TRANSCRIPT_POLL_MS[idleStep] ?? 5_000;
        const stopped = yield* Deferred.await(stop).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: Duration.millis(pollMs),
            orElse: () => Effect.succeed(false),
          }),
        );
        if (stopped) break;
      }
    }).pipe(Effect.ignoreCause, Effect.forkIn(sessionScope));
  });

  const emitSubagent = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
    source?: "activity",
  ) {
    const update: AcpAdapterV2SubagentUpdate =
      context.interrupted && reported.status === "failed"
        ? { ...reported, status: "interrupted" }
        : reported;
    // Hydration uses a new toolCallId but references the original child by subagent_id or task id.
    const existing =
      context.subagents.get(update.nativeTaskId) ??
      (update.childSessionId !== null
        ? context.subagentsBySessionId.get(update.childSessionId)
        : undefined);
    const updateIsTerminal = acpSubagentStatusIsTerminal(update.status);
    if (
      existing !== undefined &&
      acpSubagentStatusIsTerminal(existing.task.status) &&
      !updateIsTerminal
    ) {
      // Only a fresh activity scan can reopen an idle launch. Replayed spawn ACKs cannot.
      if (source !== "activity" || existing.task.status !== "idle" || update.status !== "running")
        return;
      yield* stopSubagentTranscriptFollower(existing);
      existing.transcriptFollowerStop = undefined;
      existing.transcriptTrailingDrainStop = undefined;
      trailingTranscriptDrains.delete(existing);
      existing.terminalStatusProjected = false;
      existing.assistantText = "";
      existing.task = { ...existing.task, result: null };
    }
    if (
      existing !== undefined &&
      existing.task.status === update.status &&
      updateIsTerminal &&
      existing.terminalStatusProjected
    ) {
      return;
    }
    // Empty-prompt hydration must match existing lineage; only spawn ACKs can create it.
    if (existing === undefined) {
      const isHydrationOnly = update.prompt === "" && update.title === null;
      if (isHydrationOnly || update.suppressNormalTool === false) {
        return;
      }
    }
    const now = yield* DateTime.now;
    const nativeTaskId = existing?.task.nativeTaskRef?.nativeId ?? update.nativeTaskId;
    const nativeItemRef = strongNativeRef(driver, nativeTaskId);
    const nodeId = existing?.task.id ?? ctx.ops.providerNodeId(nativeTaskId);
    const childThreadId =
      existing?.childThreadId ??
      idAllocator.derive.subagentThread({
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        nativeThreadId: `${context.nativeThreadId}:task:${nativeTaskId}`,
      });
    const childRootNodeId =
      existing?.childRootNodeId ?? ctx.ops.providerNodeId(`${nativeTaskId}:child-root`);
    const turnItemId = existing?.turnItemId ?? ctx.ops.providerTurnItemId(nativeTaskId);
    const turnItemOrdinal =
      existing?.turnItemOrdinal ?? (yield* ctx.ops.resolveItemOrdinal(context, nativeTaskId));
    const taskStatus = update.status;
    const task: OrchestrationV2Subagent = {
      ...(existing?.task ?? {
        id: nodeId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        parentNodeId: context.input.rootNodeId,
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: nativeItemRef,
        prompt: update.prompt,
        title: update.title,
        result: null,
        startedAt: now,
      }),
      model: update.model?.trim() || existing?.task.model || null,
      status: taskStatus,
      result: update.result ?? existing?.task.result ?? null,
      completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
      updatedAt: now,
    };
    const subagent: ActiveAcpSubagent = existing ?? {
      task,
      launchModelSelection: nativeSubagentModelSelection({
        parent: context.input.modelSelection,
        requestedModel: task.model,
        reportsExecutedModel: flavor.readSubagentTranscript !== undefined,
      }),
      rootSessionId: context.nativeThreadId,
      childThreadId,
      childRootNodeId,
      turnItemId,
      turnItemOrdinal,
      providerTurnId: context.providerTurnId,
      parentProviderThreadId: context.input.providerThread.id,
      childSessionId: null,
      assistantText: "",
      assistantMessages: new Map(),
      pendingAssistantMessages: new Set(),
      childItemOrdinals: new Map(),
      nextChildOrdinal: 101,
      terminalStatusProjected: false,
      toolState: {
        tools: new Map(),
        toolUpdatesSkipped: new Map(),
        toolStartedAt: new Map(),
        heldOutput: new Map(),
      },
      interruptedToolIds: new Set(),
      toolSessionIds: new Map(),
      transcriptEntryFingerprints: new Map(),
      transcriptStartedAt: new Map(),
      transcriptOpenEntries: new Map(),
      lastTranscriptEntryKinds: new Map(),
      transcriptExecutedModels: new Map(),
      transcriptDrainPermit: yield* Semaphore.make(1),
      transcriptFollowerStop: undefined,
      transcriptTrailingDrainStop: undefined,
    };
    subagent.task = task;
    context.subagents.set(nativeTaskId, subagent);

    if (existing === undefined) {
      yield* ctx.ops.emitProviderEvent({
        type: "app_thread.created",
        driver,
        appThread: makeSubagentChildThread({
          parentThread: context.input.appThread,
          childThreadId,
          parentNodeId: nodeId,
          activeProviderThreadId: null,
          providerInstanceId: context.input.modelSelection.instanceId,
          modelSelection: subagent.launchModelSelection,
          title: subagentThreadTitle({
            parentTitle: context.input.appThread.title,
            title: update.title,
            prompt: update.prompt,
            ordinal: context.subagents.size,
          }),
          now,
          createdBy: "agent",
          creationSource: "provider",
        }),
      });
      const promptNativeItemId = `${nativeTaskId}:prompt`;
      const promptArtifacts = makeSubagentConversationArtifacts({
        senderThreadId: context.input.threadId,
        messageId: ctx.ops.providerMessageId(promptNativeItemId),
        turnItemId: ctx.ops.providerTurnItemId(promptNativeItemId),
        threadId: childThreadId,
        rootNodeId: childRootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: promptNativeItemId, strength: "weak" },
        role: "user",
        text: update.prompt,
        ordinal: 100,
        now,
      });
      yield* ctx.ops.emitProviderEvent({
        type: "message.updated",
        driver,
        message: promptArtifacts.message,
      });
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver,
        turnItem: promptArtifacts.turnItem,
      });
    }

    const childSessionId = update.childSessionId;
    if (childSessionId !== null && subagent.childSessionId === null) {
      subagent.childSessionId = childSessionId;
      context.subagentsBySessionId.set(childSessionId, subagent);
      const providerThread = makeProviderThread({
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        idAllocator,
        appThreadId: childThreadId,
        providerSessionId: input.providerSessionId,
        nativeThreadId: childSessionId,
        ...(ctx.cell.itemIdentityVersion === undefined
          ? {}
          : { itemIdentityVersion: ctx.cell.itemIdentityVersion }),
        forkedFrom: {
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
        },
        now,
      });
      subagent.task = { ...subagent.task, providerThreadId: providerThread.id };
      yield* Ref.update(providerThreadByNativeSessionId, (current) =>
        new Map(current).set(childSessionId, providerThread),
      );
      yield* ctx.ops.emitProviderEvent({
        type: "provider_thread.updated",
        driver,
        providerThread: { ...providerThread, status: "idle" },
      });
      const buffered = context.pendingSubagentNotifications.get(childSessionId) ?? [];
      context.pendingSubagentNotifications.delete(childSessionId);
      yield* Effect.forEach(
        buffered,
        (notification) => projectSubagentNotification(subagent, notification, context),
        { concurrency: 1, discard: true },
      );
    }

    if (acpSubagentStatusIsTerminal(taskStatus)) {
      yield* stopSubagentTranscriptFollower(subagent);
      yield* drainSubagentTranscript(subagent, true);
      yield* startSubagentTrailingTranscriptDrain(subagent, taskStatus);
      yield* terminalizeSubagentTools(subagent, endedChildToolStatus(taskStatus));
      yield* flushSubagentTools(subagent);
    }

    yield* flushSubagentAssistant(subagent);
    // A failed child's result explains the failure; it is not the child's reply.
    if (
      taskStatus !== "running" &&
      reported.status !== "failed" &&
      subagent.assistantText.length === 0 &&
      update.result !== null
    ) {
      yield* emitSubagentAssistant(subagent, update.result);
    }
    const result = update.result ?? subagent.task.result ?? (subagent.assistantText || null);
    subagent.task = {
      ...subagent.task,
      status: taskStatus,
      result,
      completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
      updatedAt: now,
    };
    const providerThreadId = subagent.task.providerThreadId;
    yield* ctx.ops.emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: subagent.task.runId,
        parentNodeId: subagent.task.parentNodeId,
        rootNodeId: subagent.task.parentNodeId,
        kind: "subagent",
        status: taskStatus,
        countsForRun: false,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
      },
    });
    yield* ctx.ops.emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: childRootNodeId,
        threadId: childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: childRootNodeId,
        kind: "root_turn",
        status: taskStatus,
        countsForRun: false,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
      },
    });
    yield* ctx.ops.emitProviderEvent({ type: "subagent.updated", driver, subagent: subagent.task });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: subagent.task.runId,
        nodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: turnItemOrdinal,
        status: taskStatus,
        title: subagent.task.title,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
        updatedAt: now,
        type: "subagent",
        subagentId: subagent.task.id,
        origin: "provider_native",
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        childThreadId,
        prompt: subagent.task.prompt,
        result,
      },
    });
    if (acpSubagentStatusIsTerminal(taskStatus)) {
      subagent.terminalStatusProjected = true;
    } else {
      yield* startSubagentTranscriptFollower(subagent);
    }
  });
  return {
    flushPendingSubagentAssistant,
    flushSubagentAssistant,
    projectSubagentNotification,
    projectSubagentTool,
    terminalizeSubagentTools,
    flushSubagentTools,
    drainSubagentTranscript,
    stopSubagentTranscriptFollower,
    startSubagentTrailingTranscriptDrain,
    emitSubagent,
  } satisfies Pick<
    AcpOps,
    | "flushPendingSubagentAssistant"
    | "flushSubagentAssistant"
    | "projectSubagentNotification"
    | "projectSubagentTool"
    | "terminalizeSubagentTools"
    | "flushSubagentTools"
    | "drainSubagentTranscript"
    | "stopSubagentTranscriptFollower"
    | "startSubagentTrailingTranscriptDrain"
    | "emitSubagent"
  >;
}

export function makeAcpSubagentCarryoverOps(ctx: AcpSessionContext) {
  const { driver, flavor } = ctx.adapter;
  const { carryoverSubagents, activeTurn, activeSessionId } = ctx.state;

  const mutateCarryoverSubagentStatus = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
    resultOverride?: string | null,
  ) {
    const now = yield* DateTime.now;
    const result =
      resultOverride !== undefined && resultOverride !== null && resultOverride.length > 0
        ? resultOverride
        : (subagent.task.result ?? (subagent.assistantText || null));
    const completedAt = acpSubagentStatusIsTerminal(status) ? now : null;
    subagent.task = {
      ...subagent.task,
      status,
      result,
      completedAt,
      updatedAt: now,
    };
  });

  const projectCarryoverSubagentStatus = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
    resultOverride?: string | null,
  ) {
    if (acpSubagentStatusIsTerminal(status)) {
      yield* ctx.ops.stopSubagentTranscriptFollower(subagent);
      yield* ctx.ops.drainSubagentTranscript(subagent, true);
      yield* ctx.ops.startSubagentTrailingTranscriptDrain(subagent, status);
      yield* ctx.ops.terminalizeSubagentTools(subagent, endedChildToolStatus(status));
      yield* ctx.ops.flushSubagentTools(subagent);
    }
    yield* ctx.ops.flushSubagentAssistant(subagent);
    yield* mutateCarryoverSubagentStatus(subagent, status, resultOverride);
    const now = subagent.task.updatedAt;
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id;
    const nativeItemRef = strongNativeRef(driver, nativeTaskId);
    const parentProviderThreadId = subagent.parentProviderThreadId;
    const result = subagent.task.result;
    const completedAt = subagent.task.completedAt;
    yield* ctx.ops.emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: subagent.task.id,
        threadId: subagent.task.threadId,
        runId: subagent.task.runId,
        parentNodeId: subagent.task.parentNodeId,
        rootNodeId: subagent.task.parentNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: parentProviderThreadId,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt,
      },
    });
    yield* ctx.ops.emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: subagent.childRootNodeId,
        threadId: subagent.childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: subagent.childRootNodeId,
        kind: "root_turn",
        status,
        countsForRun: false,
        providerThreadId: subagent.task.providerThreadId,
        providerTurnId: null,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt,
      },
    });
    yield* ctx.ops.emitProviderEvent({
      type: "subagent.updated",
      driver,
      subagent: subagent.task,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: subagent.turnItemId,
        threadId: subagent.task.threadId,
        runId: subagent.task.runId,
        nodeId: subagent.task.id,
        providerThreadId: parentProviderThreadId,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: subagent.turnItemOrdinal,
        status: status === "rolled_back" ? "interrupted" : status,
        title: subagent.task.title,
        startedAt: subagent.task.startedAt,
        completedAt,
        updatedAt: now,
        type: "subagent",
        subagentId: subagent.task.id,
        origin: "provider_native",
        driver,
        providerInstanceId: subagent.task.providerInstanceId,
        childThreadId: subagent.childThreadId,
        prompt: subagent.task.prompt,
        result,
      },
    });
    if (acpSubagentStatusIsTerminal(status)) {
      subagent.terminalStatusProjected = true;
    }
  });

  const updateCarryoverSubagentStatus = Effect.fnUntraced(function* (
    nativeIdOrChildSessionId: string,
    status: OrchestrationV2Subagent["status"],
    result?: string | null,
    options?: { readonly project?: boolean },
  ) {
    const carryover = yield* Ref.get(carryoverSubagents);
    if (carryover === null) return false;
    const match = carryover.subagents.find((subagent) => {
      const nativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
      return (
        nativeId === nativeIdOrChildSessionId ||
        subagent.childSessionId === nativeIdOrChildSessionId
      );
    });
    if (match === undefined) return false;
    const shouldProject = options?.project !== false;
    if (match.task.status === status) {
      if (!shouldProject || match.terminalStatusProjected) {
        return true;
      }
      yield* projectCarryoverSubagentStatus(match, status, result);
      return true;
    }
    if (!acpSubagentStatusBlocksTurnSettlement(match.task.status)) {
      return false;
    }
    if (!shouldProject) {
      yield* mutateCarryoverSubagentStatus(match, status, result);
    } else {
      yield* projectCarryoverSubagentStatus(match, status, result);
    }
    return true;
  });

  const finishSubagentFromNotice = Effect.fnUntraced(function* (notice: {
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) {
    const context = yield* Ref.get(activeTurn);
    const subagent =
      context === null ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
    const known =
      subagent ??
      (yield* Ref.get(carryoverSubagents))?.subagents.find(
        (candidate) =>
          candidate.childSessionId === notice.childSessionId ||
          candidate.task.nativeTaskRef?.nativeId === notice.childSessionId,
      );
    if (known !== undefined && acpSubagentStatusBlocksTurnSettlement(known.task.status)) {
      yield* ctx.ops.recordWakeReport(notice.childSessionId, {
        kind: "subagent",
        label: known.task.title ?? known.task.prompt,
        outcome: notice.status,
        childThreadId: known.childThreadId,
      });
    }
    if (context !== null && subagent !== undefined && !context.finalized) {
      if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return;
      yield* ctx.ops.emitSubagent(context, {
        nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: notice.status,
        childSessionId: notice.childSessionId,
        result: notice.result,
        suppressNormalTool: true,
      });
      yield* ctx.ops.rearmDeferredFinalize(context);
      return;
    }
    const carryover = yield* Ref.get(carryoverSubagents);
    yield* updateCarryoverSubagentStatus(notice.childSessionId, notice.status, notice.result, {
      project:
        carryover !== null &&
        carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
        carryover.projectsLateTerminals,
    });
  });

  ctx.cell.applyFinalizedActiveTurnSubagentTerminal = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    notification: EffectAcpSchema.SessionNotification,
  ) {
    if (flavor.extractSubagentUpdate === undefined) return false;

    const applyTerminal = Effect.fnUntraced(function* (
      subagent: ActiveAcpSubagent,
      update: AcpAdapterV2SubagentUpdate,
    ) {
      if (!acpSubagentStatusIsTerminal(update.status)) return false;
      if (acpSubagentStatusIsTerminal(subagent.task.status)) {
        if (subagent.terminalStatusProjected || context.finalizedStatus !== "completed") {
          return true;
        }
      }
      if (context.finalizedStatus === "completed") {
        yield* ctx.ops.emitSubagent(context, update);
      } else {
        yield* mutateCarryoverSubagentStatus(subagent, update.status, update.result);
      }
      return true;
    });

    const sessionUpdate = notification.update;
    if (
      sessionUpdate.sessionUpdate === "tool_call" ||
      sessionUpdate.sessionUpdate === "tool_call_update"
    ) {
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const subagentUpdate = ctx.ops.extractSubagentUpdate(toolCall);
        if (subagentUpdate === undefined || !acpSubagentStatusIsTerminal(subagentUpdate.status)) {
          continue;
        }
        const subagent =
          context.subagents.get(subagentUpdate.nativeTaskId) ??
          (subagentUpdate.childSessionId === null
            ? undefined
            : context.subagentsBySessionId.get(subagentUpdate.childSessionId)) ??
          context.subagentsBySessionId.get(notification.sessionId);
        if (subagent === undefined) continue;
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        if (
          subagentUpdate.nativeTaskId !== nativeTaskId &&
          (subagentUpdate.childSessionId === null ||
            (subagentUpdate.childSessionId !== subagent.childSessionId &&
              subagentUpdate.childSessionId !== notification.sessionId))
        ) {
          continue;
        }
        if (yield* applyTerminal(subagent, subagentUpdate)) return true;
      }
    }

    if (
      sessionUpdate.sessionUpdate === "user_message_chunk" &&
      sessionUpdate.content.type === "text" &&
      flavor.extractSubagentEndNotice !== undefined
    ) {
      const notice = flavor.extractSubagentEndNotice(sessionUpdate.content.text);
      const subagent =
        notice === undefined ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
      if (notice !== undefined && subagent !== undefined) {
        return yield* applyTerminal(subagent, {
          nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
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

    return false;
  });

  const projectDeferredCarryoverTerminals = Effect.fnUntraced(function* (
    subagents: ReadonlyArray<ActiveAcpSubagent>,
  ) {
    for (const subagent of subagents) {
      if (
        acpSubagentStatusBlocksTurnSettlement(subagent.task.status) ||
        subagent.terminalStatusProjected
      ) {
        continue;
      }
      yield* projectCarryoverSubagentStatus(subagent, subagent.task.status, subagent.task.result);
    }
  });

  const terminalizeCarryoverSubagents = Effect.fnUntraced(function* (
    carryover: AcpCarryoverSubagents | null,
  ) {
    if (carryover === null) return;
    for (const subagent of carryover.subagents) {
      yield* ctx.ops.terminalizeSubagentTools(subagent);
      if (acpSubagentStatusIsTerminal(subagent.task.status)) {
        if (!subagent.terminalStatusProjected) {
          yield* projectCarryoverSubagentStatus(
            subagent,
            subagent.task.status,
            subagent.task.result,
          );
        }
        continue;
      }
      yield* projectCarryoverSubagentStatus(subagent, "interrupted");
    }
  });
  return {
    updateCarryoverSubagentStatus,
    finishSubagentFromNotice,
    projectDeferredCarryoverTerminals,
    terminalizeCarryoverSubagents,
  } satisfies Pick<
    AcpOps,
    | "updateCarryoverSubagentStatus"
    | "finishSubagentFromNotice"
    | "projectDeferredCarryoverTerminals"
    | "terminalizeCarryoverSubagents"
  >;
}
