import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  ProviderDriverKind,
} from "@hobotnica/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { IdAllocatorV2Derive } from "./IdAllocator.ts";
import type { ProviderAdapterV2Event } from "./ProviderAdapter.ts";

export function strongNativeRef(driver: ProviderDriverKind, nativeId: string) {
  return { driver, nativeId, strength: "strong" as const };
}

/** The node, turn item, and message ids every adapter derives for one native provider item. */
export function providerItemIds(
  derive: IdAllocatorV2Derive,
  input: { readonly driver: ProviderDriverKind; readonly nativeItemId: string },
) {
  return {
    nodeId: derive.nodeFromProviderItem(input),
    turnItemId: derive.turnItemFromProviderItem(input),
    messageId: derive.messageFromProviderItem(input),
  };
}

/** Where a provider item sits in the projection: shared by its node and its turn item. */
export interface ProviderItemPlacement {
  readonly threadId: OrchestrationV2ExecutionNode["threadId"];
  readonly runId: OrchestrationV2ExecutionNode["runId"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["parentNodeId"];
  readonly rootNodeId: OrchestrationV2ExecutionNode["rootNodeId"];
  readonly providerThreadId: OrchestrationV2ExecutionNode["providerThreadId"];
  readonly providerTurnId: OrchestrationV2ExecutionNode["providerTurnId"];
}

/** Builds a provider item's execution node and the envelope fields its turn item shares. */
export function providerItemEnvelope(input: {
  readonly placement: ProviderItemPlacement;
  readonly nodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly kind: OrchestrationV2ExecutionNode["kind"];
  readonly status: OrchestrationV2TurnItemStatus;
  /** The node's status when it differs from the turn item's. */
  readonly nodeStatus?: OrchestrationV2ExecutionNode["status"];
  readonly nativeItemRef: OrchestrationV2ExecutionNode["nativeItemRef"];
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
  readonly title?: string | null;
  readonly parentItemId?: OrchestrationV2TurnItem["parentItemId"];
  readonly countsForRun?: boolean;
  readonly runtimeRequestId?: OrchestrationV2ExecutionNode["runtimeRequestId"];
}) {
  const { placement } = input;
  const node: OrchestrationV2ExecutionNode = {
    id: input.nodeId,
    threadId: placement.threadId,
    runId: placement.runId,
    parentNodeId: placement.parentNodeId,
    rootNodeId: placement.rootNodeId,
    kind: input.kind,
    status: input.nodeStatus ?? input.status,
    countsForRun: input.countsForRun ?? false,
    providerThreadId: placement.providerThreadId,
    providerTurnId: placement.providerTurnId,
    nativeItemRef: input.nativeItemRef,
    runtimeRequestId: input.runtimeRequestId ?? null,
    checkpointScopeId: null,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
  };
  const turnItemFields = {
    id: input.turnItemId,
    threadId: placement.threadId,
    runId: placement.runId,
    nodeId: input.nodeId,
    providerThreadId: placement.providerThreadId,
    providerTurnId: placement.providerTurnId,
    nativeItemRef: input.nativeItemRef,
    parentItemId: input.parentItemId ?? null,
    ordinal: input.ordinal,
    status: input.status,
    title: input.title ?? null,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    updatedAt: input.updatedAt,
  };
  return { node, turnItemFields };
}

/** An assistant message's node, conversation message, and turn item, streamed or settled. */
export function assistantMessageArtifacts(input: {
  readonly placement: ProviderItemPlacement;
  readonly ids: ReturnType<typeof providerItemIds>;
  readonly nativeItemRef: OrchestrationV2ExecutionNode["nativeItemRef"];
  readonly text: string;
  readonly ordinal: number;
  readonly status: "running" | "completed" | "interrupted";
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
  readonly createdAt: DateTime.Utc;
  readonly phase?: "commentary" | "partial_answer" | "final_answer";
  readonly delivery?: "async";
}) {
  const streaming = input.status === "running";
  const { node, turnItemFields } = providerItemEnvelope({
    placement: input.placement,
    nodeId: input.ids.nodeId,
    turnItemId: input.ids.turnItemId,
    kind: "assistant_message",
    status: input.status,
    nativeItemRef: input.nativeItemRef,
    ordinal: input.ordinal,
    startedAt: input.startedAt,
    completedAt: streaming ? null : input.updatedAt,
    updatedAt: input.updatedAt,
  });
  const message: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: input.ids.messageId,
    threadId: input.placement.threadId,
    runId: input.placement.runId,
    nodeId: input.ids.nodeId,
    role: "assistant",
    text: input.text,
    attachments: [],
    streaming,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
  const turnItem = {
    ...turnItemFields,
    type: "assistant_message" as const,
    ...(input.phase === undefined ? {} : { phase: input.phase }),
    ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
    messageId: input.ids.messageId,
    text: input.text,
    streaming,
  } satisfies OrchestrationV2TurnItem;
  return { node, message, turnItem };
}

/** The waiting node, pending request, and turn item fields for a question the provider asks. */
export function runtimeRequestArtifacts(input: {
  readonly placement: ProviderItemPlacement;
  readonly requestId: OrchestrationV2RuntimeRequest["id"];
  readonly nodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly nodeKind: "approval_request" | "user_input_request";
  readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
  readonly nativeItemRef: OrchestrationV2ExecutionNode["nativeItemRef"];
  readonly nativeRequestRef: OrchestrationV2RuntimeRequest["nativeRequestRef"];
  readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"];
  readonly ordinal: number;
  readonly createdAt: DateTime.Utc;
}) {
  const { node, turnItemFields } = providerItemEnvelope({
    placement: input.placement,
    nodeId: input.nodeId,
    turnItemId: input.turnItemId,
    kind: input.nodeKind,
    status: "waiting",
    nativeItemRef: input.nativeItemRef,
    ordinal: input.ordinal,
    startedAt: input.createdAt,
    completedAt: null,
    updatedAt: input.createdAt,
    runtimeRequestId: input.requestId,
  });
  const request: OrchestrationV2RuntimeRequest = {
    id: input.requestId,
    nodeId: input.nodeId,
    providerTurnId: input.placement.providerTurnId,
    nativeRequestRef: input.nativeRequestRef,
    kind: input.requestKind,
    status: "pending",
    responseCapability: input.responseCapability,
    createdAt: input.createdAt,
    resolvedAt: null,
  };
  return { node, request, turnItemFields };
}

/** A notice in a turn's transcript. It hangs under an existing node and has none of its own. */
export function systemNoticeTurnItem(
  derive: IdAllocatorV2Derive,
  input: {
    readonly driver: ProviderDriverKind;
    readonly placement: Pick<
      ProviderItemPlacement,
      "threadId" | "runId" | "providerThreadId" | "providerTurnId"
    >;
    readonly nodeId: OrchestrationV2ExecutionNode["id"];
    readonly nativeItemId: string;
    /** Strong when the provider itself named the item; weak for an id this adapter made up. */
    readonly strength: "strong" | "weak";
    readonly ordinal: number;
    readonly title: string;
    readonly message: string;
    readonly at: DateTime.Utc;
  },
): Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }> {
  const { driver, nativeItemId, placement, at } = input;
  return {
    id: derive.turnItemFromProviderItem({ driver, nativeItemId }),
    threadId: placement.threadId,
    runId: placement.runId,
    nodeId: input.nodeId,
    providerThreadId: placement.providerThreadId,
    providerTurnId: placement.providerTurnId,
    nativeItemRef: { driver, nativeId: nativeItemId, strength: input.strength },
    parentItemId: null,
    ordinal: input.ordinal,
    type: "system_notice",
    status: "completed",
    title: input.title,
    message: input.message,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
}

/** A todo list's or proposed plan's node, plan artifact, and turn item. */
export function planArtifacts(input: {
  readonly placement: ProviderItemPlacement;
  readonly ids: Pick<ReturnType<typeof providerItemIds>, "nodeId" | "turnItemId">;
  readonly planId: OrchestrationV2PlanArtifact["id"];
  readonly planStatus: OrchestrationV2PlanArtifact["status"];
  readonly content:
    | {
        readonly kind: "todo_list";
        readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
        readonly explanation?: string | undefined;
      }
    | { readonly kind: "proposed_plan"; readonly markdown: string };
  readonly completed: boolean;
  readonly nativeItemRef: OrchestrationV2ExecutionNode["nativeItemRef"];
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}) {
  const { content, planId, completed } = input;
  const { node, turnItemFields } = providerItemEnvelope({
    placement: input.placement,
    nodeId: input.ids.nodeId,
    turnItemId: input.ids.turnItemId,
    kind: content.kind === "todo_list" ? "todo_list" : "plan",
    status: completed ? "completed" : "running",
    nativeItemRef: input.nativeItemRef,
    ordinal: input.ordinal,
    startedAt: input.startedAt,
    completedAt: completed ? input.updatedAt : null,
    updatedAt: input.updatedAt,
  });
  const planFields = {
    id: planId,
    threadId: input.placement.threadId,
    runId: input.placement.runId,
    nodeId: input.ids.nodeId,
    status: input.planStatus,
  };
  if (content.kind === "proposed_plan") {
    const { markdown } = content;
    return {
      node,
      plan: {
        ...planFields,
        kind: "proposed_plan",
        markdown,
      } satisfies OrchestrationV2PlanArtifact,
      turnItem: {
        ...turnItemFields,
        type: "proposed_plan",
        planId,
        markdown,
        streaming: !completed,
      } satisfies OrchestrationV2TurnItem,
    };
  }
  const list = {
    steps: [...content.steps],
    ...(content.explanation === undefined ? {} : { explanation: content.explanation }),
  };
  return {
    node,
    plan: { ...planFields, kind: "todo_list", ...list } satisfies OrchestrationV2PlanArtifact,
    turnItem: {
      ...turnItemFields,
      type: "todo_list",
      planId,
      ...list,
    } satisfies OrchestrationV2TurnItem,
  };
}

/** Emits what one provider item projects to, its node first so later rows can refer to it. */
export const emitItemArtifacts = <E, R>(
  emit: (event: ProviderAdapterV2Event) => Effect.Effect<void, E, R>,
  driver: ProviderDriverKind,
  artifacts: {
    readonly node?: OrchestrationV2ExecutionNode;
    readonly message?: OrchestrationV2ConversationMessage;
    readonly plan?: OrchestrationV2PlanArtifact;
    readonly turnItem: OrchestrationV2TurnItem;
  },
): Effect.Effect<void, E, R> => {
  const { node, message, plan, turnItem } = artifacts;
  const events: ReadonlyArray<ProviderAdapterV2Event> = [
    ...(node === undefined ? [] : [{ type: "node.updated" as const, driver, node }]),
    ...(message === undefined ? [] : [{ type: "message.updated" as const, driver, message }]),
    ...(plan === undefined ? [] : [{ type: "plan.updated" as const, driver, plan }]),
    { type: "turn_item.updated", driver, turnItem },
  ];
  return Effect.forEach(events, emit, { discard: true });
};
