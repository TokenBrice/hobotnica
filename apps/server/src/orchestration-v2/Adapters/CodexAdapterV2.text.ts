import { makeProviderTextDeltaCoalescer } from "@hobotnica/provider-core/server/textDeltaCoalescer";
import {
  assistantMessageArtifacts,
  providerItemIds,
} from "@hobotnica/provider-core/server/itemEnvelope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import { codexNativeItemRef, codexItemPlacement } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

const CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS = 50;

export function* makeCodexText(ctx: CodexSessionContext) {
  const { adapterOptions } = ctx.adapter;
  const { idAllocator } = adapterOptions;
  const {
    reasoningParts,
    terminalizedNonCompletedNativeTurns,
    finalAnswerItemIdsByTurn,
    completedFinalAnswerTextsByTurn,
  } = ctx.state;
  const { ops } = ctx;

  // Reasoning and assistant-text coalescers build these artifacts on every streamed update.
  const buildAgentMessageArtifacts = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
    item: { readonly id: string; readonly text: string },
    completed: boolean,
  ) {
    const updatedAt = yield* DateTime.now;
    const { ordinal, startedAt } = yield* ops.resolveItemPosition(context, item.id);
    const phase = context.messagePhases.get(item.id);
    return assistantMessageArtifacts({
      placement: codexItemPlacement(context),
      ids: providerItemIds(idAllocator.derive, {
        driver: CODEX_PROVIDER,
        nativeItemId: item.id,
      }),
      nativeItemRef: codexNativeItemRef(item.id),
      text: item.text,
      ordinal,
      status: completed ? "completed" : "running",
      startedAt,
      updatedAt,
      createdAt: startedAt,
      ...(phase === undefined ? {} : { phase }),
      ...(context.asyncMessageIds.has(item.id) ? { delivery: "async" as const } : {}),
    });
  });

  const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const part = reasoningParts.get(update.itemId);
        if (part === undefined) return;
        const context = yield* ops.awaitActiveTurn(update.turnId);
        if (context === undefined) return;
        const artifacts = yield* buildAgentMessageArtifacts(
          context,
          { id: update.itemId, text: update.text },
          update.completed,
        );
        const interrupted = (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(
          update.turnId,
        );
        const { messageId: _messageId, ...item } = artifacts.turnItem;
        const nativeItemRef = codexNativeItemRef(part.nativeItemId);
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: {
            ...artifacts.node,
            kind: "reasoning",
            nativeItemRef,
            ...(interrupted ? { status: "interrupted" as const } : {}),
          },
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: {
            ...item,
            type: "reasoning",
            nativeItemRef,
            ...(interrupted ? { status: "interrupted" as const } : {}),
          },
        });
      }),
  });

  const reasoningPartKey = (
    turnId: string,
    nativeItemId: string,
    stream: "summary" | "content",
    index: number,
  ) => {
    const key = JSON.stringify([turnId, nativeItemId, stream, index]);
    reasoningParts.set(key, { turnId, nativeItemId, stream, index });
    return key;
  };

  const appendReasoning = Effect.fn("CodexAdapterV2.appendReasoning")(function* (
    payload: { turnId: string; itemId: string; delta: string },
    stream: "summary" | "content",
    index: number,
  ) {
    const context = yield* ops.awaitActiveTurn(payload.turnId);
    if (context === undefined || payload.delta.length === 0) return;
    yield* ops.completeProviderRetry(context, yield* DateTime.now);
    const itemId = reasoningPartKey(payload.turnId, payload.itemId, stream, index);
    // Reserve positions before delayed flushes so later tools stay after them.
    yield* ops.resolveItemOrdinal(context, itemId);
    yield* reasoningDeltas.append({ turnId: payload.turnId, itemId, delta: payload.delta });
  });

  const completeReasoning = Effect.fn("CodexAdapterV2.completeReasoning")(function* (
    turnId: string,
    item: { id: string; summary?: ReadonlyArray<string>; content?: ReadonlyArray<string> },
  ) {
    for (const stream of ["summary", "content"] as const) {
      for (const [index] of (item[stream] ?? []).entries()) {
        reasoningPartKey(turnId, item.id, stream, index);
      }
    }
    for (const [key, part] of reasoningParts) {
      if (part.turnId !== turnId || part.nativeItemId !== item.id) continue;
      const finalText = item[part.stream]?.[part.index];
      yield* reasoningDeltas.complete({
        turnId,
        itemId: key,
        ...(finalText ? { finalText } : {}),
        emitEmpty: false,
      });
      reasoningParts.delete(key);
    }
  });

  const agentMessageDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const context = yield* ops.awaitActiveTurn(update.turnId);
        if (context === undefined) {
          return;
        }
        const finalAnswerItem =
          !context.asyncMessageIds.has(update.itemId) &&
          (yield* Ref.get(finalAnswerItemIdsByTurn)).get(update.turnId)?.has(update.itemId);
        if (finalAnswerItem) {
          const finalAnswerItemIds = (yield* Ref.get(finalAnswerItemIdsByTurn)).get(update.turnId);
          const completedTexts =
            (yield* Ref.get(completedFinalAnswerTextsByTurn)).get(update.turnId) ??
            new Set<string>();
          const firstFinalAnswerItemId = finalAnswerItemIds?.values().next().value;
          const duplicateCompletion =
            update.completed &&
            completedTexts.size > 0 &&
            (update.text.length === 0 || completedTexts.has(update.text));
          const deferredStreamingUpdate =
            !update.completed &&
            (completedTexts.size > 0 || firstFinalAnswerItemId !== update.itemId);
          if (deferredStreamingUpdate || duplicateCompletion) {
            return;
          }
        }
        const artifacts = yield* buildAgentMessageArtifacts(
          context,
          { id: update.itemId, text: update.text },
          update.completed,
        );
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        if (update.completed) {
          yield* ops.emitProviderEvent({
            type: "message.updated",
            driver: CODEX_PROVIDER,
            message: artifacts.message,
          });
        }
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: artifacts.turnItem,
        });
        if (finalAnswerItem && update.completed) {
          ops.imageTurn(update.turnId).answer = { id: update.itemId, text: update.text };
          yield* Ref.update(completedFinalAnswerTextsByTurn, (current) => {
            const updated = new Map(current);
            const texts = new Set(updated.get(update.turnId) ?? []);
            texts.add(update.text);
            updated.set(update.turnId, texts);
            return updated;
          });
        }
      }),
  });

  return {
    buildAgentMessageArtifacts,
    reasoningDeltas,
    appendReasoning,
    completeReasoning,
    agentMessageDeltas,
  } satisfies Pick<
    CodexOps,
    | "buildAgentMessageArtifacts"
    | "reasoningDeltas"
    | "appendReasoning"
    | "completeReasoning"
    | "agentMessageDeltas"
  >;
}
