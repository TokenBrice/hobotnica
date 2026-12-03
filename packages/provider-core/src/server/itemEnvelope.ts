import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  ProviderDriverKind,
} from "@hobotnica/contracts";
import type * as DateTime from "effect/DateTime";

import type { IdAllocatorV2Derive } from "./IdAllocator.ts";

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
