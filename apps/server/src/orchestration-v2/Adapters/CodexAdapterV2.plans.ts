import { makeProviderTextDeltaCoalescer } from "@hobotnica/provider-core/server/textDeltaCoalescer";
import {
  emitItemArtifacts,
  planArtifacts,
  providerItemIds,
} from "@hobotnica/provider-core/server/itemEnvelope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import { codexNativeItemRef, codexItemPlacement } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

// Plan flushes store three copies; use the client's assistant-text cadence.
const CODEX_PLAN_DELTA_FLUSH_INTERVAL_MS = 400;
const MAX_TRACKED_PLAN_IDS = 2_048;

export function* makeCodexPlans(ctx: CodexSessionContext) {
  const { adapterOptions } = ctx.adapter;
  const { idAllocator } = adapterOptions;
  const { planIds, terminalizedNonCompletedNativeTurns } = ctx.state;
  const { ops } = ctx;

  const resolvePlanId =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveCodexTurnContext, planKey: string) {
      const existing = (yield* Ref.get(planIds)).get(planKey);
      if (existing !== undefined) {
        return existing;
      }
      const planId = yield* idAllocator.allocate.plan({
        threadId: context.projectionThreadId,
        ...(context.projectionRunId === null ? {} : { runId: context.projectionRunId }),
        driver: CODEX_PROVIDER,
      });
      yield* Ref.update(planIds, (current) => {
        const updated = new Map(current);
        updated.set(planKey, planId);
        while (updated.size > MAX_TRACKED_PLAN_IDS) {
          const oldest = updated.keys().next().value;
          if (oldest === undefined) break;
          updated.delete(oldest);
        }
        return updated;
      });
      return planId;
    });

  // The plan coalescer builds these artifacts on every streamed update.
  const buildPlanArtifacts = Effect.fnUntraced(function* (input: {
    readonly context: ActiveCodexTurnContext;
    readonly nativeItemId: string;
    readonly completed: boolean;
    readonly content: Parameters<typeof planArtifacts>[0]["content"];
  }) {
    const { context, nativeItemId } = input;
    const updatedAt = yield* DateTime.now;
    const planId = yield* resolvePlanId(context, nativeItemId);
    return planArtifacts({
      placement: codexItemPlacement(context),
      ids: providerItemIds(idAllocator.derive, { driver: CODEX_PROVIDER, nativeItemId }),
      planId,
      // A finished proposal stays active until Implement consumes it.
      planStatus: "active",
      content: input.content,
      completed: input.completed,
      nativeItemRef: codexNativeItemRef(nativeItemId),
      ...(yield* ops.resolveItemPosition(context, nativeItemId)),
      updatedAt,
    });
  });

  const planDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: CODEX_PLAN_DELTA_FLUSH_INTERVAL_MS,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const resolved = yield* ops.resolveItemEventContext(update.turnId);
        if (resolved === undefined) return;
        const interrupted = (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(
          update.turnId,
        );
        const artifacts = yield* buildPlanArtifacts({
          context: resolved.context,
          nativeItemId: update.itemId,
          completed: update.completed && !interrupted,
          content: { kind: "proposed_plan", markdown: update.text },
        });
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
      }, Effect.orDie),
  });

  return { planDeltas, buildPlanArtifacts } satisfies Pick<
    CodexOps,
    "planDeltas" | "buildPlanArtifacts"
  >;
}
