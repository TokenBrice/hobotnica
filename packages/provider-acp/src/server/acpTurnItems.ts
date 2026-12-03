import {
  providerItemEnvelope,
  providerItemIds,
} from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2ProviderFailure,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { AcpPlanUpdate } from "./runtimeModel.ts";
import { makeProviderRetryTurnItem } from "@hobotnica/provider-core/server/failure";
import { nonEmptyText } from "./acpToolProjection.ts";
import {
  acpItemPlacement,
  type AcpOps,
  type AcpSessionContext,
  type ActiveAcpTurn,
} from "./acpSession.ts";

export function makeAcpRetryAndProposedPlanOps(ctx: AcpSessionContext) {
  const { driver, idAllocator } = ctx.adapter;
  const { activeTurn, stoppedRunQuarantine, lastCapturedProposedPlan } = ctx.state;

  const emitProviderRetry = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "running" | "completed" | "interrupted" | "cancelled",
  ) {
    const state = context.providerRetry;
    if (state === undefined) return;
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: makeProviderRetryTurnItem({
        driver,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        ...state,
        status,
        updatedAt: yield* DateTime.now,
      }),
    });
    if (status !== "running") context.providerRetry = undefined;
  });

  const reportProviderRetry = Effect.fnUntraced(function* (notice: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) {
    const context = yield* Ref.get(activeTurn);
    if (
      context === null ||
      context.finalized ||
      context.interrupted ||
      context.nativeThreadId !== notice.sessionId ||
      (yield* Ref.get(stoppedRunQuarantine))
    )
      return;
    const previous = context.providerRetry;
    context.providerRetry = {
      failure: notice.failure,
      retry: {
        attempt: (previous?.retry.attempt ?? 0) + 1,
        maxAttempts: null,
        retryDelayMs: null,
      },
      startedAt: previous?.startedAt ?? (yield* DateTime.now),
      itemOrdinal:
        previous?.itemOrdinal ??
        (yield* ctx.ops.resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`)),
    };
    yield* emitProviderRetry(context, "running");
  });
  const captureProposedPlan = Effect.fnUntraced(function* (input: {
    readonly planMarkdown: string;
  }) {
    const context = yield* Ref.get(activeTurn);
    if (context === null) return;
    const markdown = input.planMarkdown.trim();
    if (markdown.length === 0) return;
    const previous = yield* Ref.get(lastCapturedProposedPlan);
    if (
      previous !== null &&
      previous.nativeTurnId === context.nativeTurnId &&
      previous.markdown === markdown
    ) {
      return;
    }
    const nativeItemId = `${context.nativeTurnId}:proposed-plan`;
    const planId =
      previous !== null && previous.nativeTurnId === context.nativeTurnId
        ? previous.planId
        : yield* idAllocator.allocate
            .plan({
              threadId: context.input.threadId,
              runId: context.input.runId,
              driver,
            })
            .pipe(Effect.orDie);
    yield* Ref.set(lastCapturedProposedPlan, {
      nativeTurnId: context.nativeTurnId,
      markdown,
      planId,
    });
    const now = yield* DateTime.now;
    const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
      driver,
      nativeItemId,
    });
    const ordinal = yield* ctx.ops.resolveItemOrdinal(context, nativeItemId);
    const nativeItemRef = { driver, nativeId: nativeItemId, strength: "weak" as const };
    const { node, turnItemFields } = providerItemEnvelope({
      placement: acpItemPlacement(context),
      nodeId,
      turnItemId,
      kind: "plan",
      status: "completed",
      nativeItemRef,
      ordinal,
      startedAt: context.startedAt,
      completedAt: now,
      updatedAt: now,
    });
    yield* ctx.ops.emitProviderEvent({ type: "node.updated", driver, node });
    yield* ctx.ops.emitProviderEvent({
      type: "plan.updated",
      driver,
      plan: {
        id: planId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId,
        kind: "proposed_plan",
        status: "completed",
        markdown,
      },
    });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...turnItemFields,
        type: "proposed_plan",
        planId,
        markdown,
        streaming: false,
      },
    });
  });
  const lastProposedPlanMarkdown = Effect.gen(function* () {
    const context = yield* Ref.get(activeTurn);
    const previous = yield* Ref.get(lastCapturedProposedPlan);
    return context !== null && previous?.nativeTurnId === context.nativeTurnId
      ? previous.markdown
      : undefined;
  });
  return {
    emitProviderRetry,
    reportProviderRetry,
    captureProposedPlan,
    lastProposedPlanMarkdown,
  } satisfies Pick<
    AcpOps,
    "emitProviderRetry" | "reportProviderRetry" | "captureProposedPlan" | "lastProposedPlanMarkdown"
  >;
}

export function makeAcpPlanOps(ctx: AcpSessionContext) {
  const { idAllocator, driver } = ctx.adapter;
  const { plansBySessionId } = ctx.state;

  const emitPlan = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    update: AcpPlanUpdate,
    sessionScoped: boolean,
  ) {
    yield* ctx.ops.closeTextStreams(context);
    let plans = sessionScoped ? plansBySessionId.get(context.nativeThreadId) : context.plans;
    if (plans === undefined) {
      plans = new Map();
      plansBySessionId.set(context.nativeThreadId, plans);
    }
    const existing = plans.get(update.nativePlanId);
    if (update.kind === "removed" && existing === undefined) return;
    const now = yield* DateTime.now;
    let planState = existing;
    if (planState === undefined) {
      const nativeItemId = `${context.nativeTurnId}:plan:${encodeURIComponent(update.nativePlanId)}`;
      planState = {
        id: yield* idAllocator.allocate.plan({
          threadId: context.input.threadId,
          runId: context.input.runId,
          driver,
        }),
        startedAt: now,
        origin: {
          runId: context.input.runId,
          rootNodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemId,
          ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
        },
        latest: null,
      };
    }
    const { origin } = planState;
    const nodeId = ctx.ops.providerNodeId(origin.nativeItemId);
    const turnItemId = ctx.ops.providerTurnItemId(origin.nativeItemId);
    const planId = planState.id;
    const nativeItemRef = {
      driver,
      nativeId: origin.nativeItemId,
      strength: "weak" as const,
    };
    const base = {
      id: planId,
      threadId: context.input.threadId,
      runId: origin.runId,
      nodeId,
    } as const;
    let plan: OrchestrationV2PlanArtifact;
    if (update.kind === "removed") {
      if (planState.latest === null) return;
      plan = { ...planState.latest, status: "superseded" };
    } else if (update.kind === "items") {
      const steps: ReadonlyArray<OrchestrationV2PlanStep> = update.plan.map((step, index) => ({
        id: `acp-step-${index + 1}`,
        text: nonEmptyText(step.step, `Step ${index + 1}`),
        status:
          step.status === "inProgress"
            ? "running"
            : step.status === "completed"
              ? "completed"
              : step.status === "skipped"
                ? "skipped"
                : step.status === "failed"
                  ? "failed"
                  : "pending",
      }));
      const completed =
        steps.length > 0 &&
        steps.every(
          (step) =>
            step.status === "completed" || step.status === "skipped" || step.status === "failed",
        );
      plan = {
        ...base,
        status: completed ? "completed" : "active",
        kind: "todo_list",
        steps,
        ...(update.explanation == null ? {} : { explanation: update.explanation }),
      };
    } else {
      const markdown =
        update.kind === "markdown"
          ? update.markdown
          : update.kind === "file"
            ? `Plan file: ${update.uri}`
            : `[Unsupported ACP plan content: ${update.contentType}]`;
      plan = {
        ...base,
        status: "active",
        kind: "proposed_plan",
        markdown,
      };
    }
    planState.latest = plan;
    plans.set(update.nativePlanId, planState);
    const completed = plan.status === "completed" || plan.status === "superseded";
    const nodeKind = plan.kind === "todo_list" ? "todo_list" : "plan";
    yield* ctx.ops.emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: origin.runId,
        parentNodeId: origin.rootNodeId,
        rootNodeId: origin.rootNodeId,
        kind: nodeKind,
        status: completed ? "completed" : "running",
        countsForRun: false,
        providerThreadId: origin.providerThreadId,
        providerTurnId: origin.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: planState.startedAt,
        completedAt: completed ? now : null,
      },
    });
    yield* ctx.ops.emitProviderEvent({ type: "plan.updated", driver, plan });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: origin.runId,
        nodeId,
        providerThreadId: origin.providerThreadId,
        providerTurnId: origin.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: origin.ordinal,
        status: completed ? "completed" : "running",
        title: null,
        startedAt: planState.startedAt,
        completedAt: completed ? now : null,
        updatedAt: now,
        ...(plan.kind === "todo_list"
          ? {
              type: "todo_list" as const,
              planId,
              steps: plan.steps,
              ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
            }
          : {
              type: "proposed_plan" as const,
              planId,
              markdown: plan.markdown,
              streaming: !completed,
            }),
      },
    });
  });
  return { emitPlan } satisfies Pick<AcpOps, "emitPlan">;
}
