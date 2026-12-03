import { makeProviderTextDeltaCoalescer } from "@hobotnica/provider-core/server/textDeltaCoalescer";
import {
  providerItemEnvelope,
  providerItemIds,
} from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import { codexNativeItemRef, codexItemPlacement } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

// Plan flushes store three copies; use the client's assistant-text cadence.
const CODEX_PLAN_DELTA_FLUSH_INTERVAL_MS = 400;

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
        return updated;
      });
      return planId;
    });

  // The plan coalescer builds these artifacts on every streamed update.
  const buildProposedPlanArtifacts = Effect.fnUntraced(function* (input: {
    readonly context: ActiveCodexTurnContext;
    readonly nativeItemId: string;
    readonly status: OrchestrationV2PlanArtifact["status"];
    readonly markdown: string;
    readonly completed?: boolean;
  }) {
    const updatedAt = yield* DateTime.now;
    const completedAt = input.completed === true ? updatedAt : null;
    const planId = yield* resolvePlanId(input.context, input.nativeItemId);
    const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
      driver: CODEX_PROVIDER,
      nativeItemId: input.nativeItemId,
    });
    const { ordinal, startedAt } = yield* ops.resolveItemPosition(
      input.context,
      input.nativeItemId,
    );
    const plan: OrchestrationV2PlanArtifact = {
      id: planId,
      threadId: input.context.projectionThreadId,
      runId: input.context.projectionRunId,
      nodeId,
      kind: "proposed_plan",
      status: input.status,
      markdown: input.markdown,
    };
    const { node, turnItemFields } = providerItemEnvelope({
      placement: codexItemPlacement(input.context),
      nodeId,
      turnItemId,
      kind: "plan",
      status: input.completed === true ? "completed" : "running",
      nativeItemRef: codexNativeItemRef(input.nativeItemId),
      ordinal,
      startedAt,
      completedAt,
      updatedAt,
    });
    const turnItem: OrchestrationV2TurnItem = {
      ...turnItemFields,
      type: "proposed_plan",
      planId,
      markdown: input.markdown,
      streaming: input.completed !== true,
    };
    return { node, plan, turnItem };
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
        const artifacts = yield* buildProposedPlanArtifacts({
          context: resolved.context,
          nativeItemId: update.itemId,
          // A finished proposal stays active until Implement consumes it.
          status: "active",
          markdown: update.text,
          completed: update.completed && !interrupted,
        });
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* ops.emitProviderEvent({
          type: "plan.updated",
          driver: CODEX_PROVIDER,
          plan: artifacts.plan,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: artifacts.turnItem,
        });
      }, Effect.orDie),
  });

  const buildTodoListArtifacts = Effect.fn("CodexAdapterV2.buildTodoListArtifacts")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeItemId: string;
      readonly status: OrchestrationV2PlanArtifact["status"];
      readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
      readonly explanation?: string;
      readonly completed?: boolean;
    }) {
      const updatedAt = yield* DateTime.now;
      const completedAt = input.completed === true ? updatedAt : null;
      const planId = yield* resolvePlanId(input.context, input.nativeItemId);
      const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
        driver: CODEX_PROVIDER,
        nativeItemId: input.nativeItemId,
      });
      const { ordinal, startedAt } = yield* ops.resolveItemPosition(
        input.context,
        input.nativeItemId,
      );
      const plan: OrchestrationV2PlanArtifact = {
        id: planId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        nodeId,
        kind: "todo_list",
        status: input.status,
        steps: [...input.steps],
        ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
      };
      const { node, turnItemFields } = providerItemEnvelope({
        placement: codexItemPlacement(input.context),
        nodeId,
        turnItemId,
        kind: "todo_list",
        status: input.completed === true ? "completed" : "running",
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        ordinal,
        startedAt,
        completedAt,
        updatedAt,
      });
      const turnItem: OrchestrationV2TurnItem = {
        ...turnItemFields,
        type: "todo_list",
        planId,
        steps: [...input.steps],
        ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
      };
      return { node, plan, turnItem };
    },
  );

  return { planDeltas, buildTodoListArtifacts } satisfies Pick<
    CodexOps,
    "planDeltas" | "buildTodoListArtifacts"
  >;
}
