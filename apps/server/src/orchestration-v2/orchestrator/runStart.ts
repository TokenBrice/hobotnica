import type {
  NodeId,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ServerCommand,
} from "@hobotnica/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { OrchestratorCore } from "./core.ts";

type MessageDispatchCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "message.dispatch" }
>;

type RunStartCommand = Pick<
  MessageDispatchCommand,
  | "attachments"
  | "context"
  | "createdBy"
  | "creationSource"
  | "idleCompaction"
  | "linkedSender"
  | "manualContinuationOfRunId"
  | "messageId"
  | "restartContinuationOfRunId"
  | "scheduledTaskId"
  | "senderThreadId"
  | "sourcePlanRef"
  | "suppressedRosterIds"
  | "threadId"
  | "usageLimitContinuationOfRunId"
>;

type RunId = OrchestrationV2Run["id"];
type ProviderThreadId = OrchestrationV2RunAttempt["providerThreadId"];

/** Who sent the message, shared by its conversation message and its user turn item. */
export const messageProvenanceFields = (
  command: Pick<
    RunStartCommand,
    | "createdBy"
    | "creationSource"
    | "idleCompaction"
    | "linkedSender"
    | "scheduledTaskId"
    | "senderThreadId"
  >,
) => ({
  createdBy: command.createdBy,
  creationSource: command.creationSource,
  ...(command.scheduledTaskId === undefined ? {} : { scheduledTaskId: command.scheduledTaskId }),
  ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
  ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
  ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
});

/** The run fields a new run copies from the dispatch that names its plan or source run. */
export const runContinuationFields = (command: RunStartCommand) => ({
  ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
  ...(command.restartContinuationOfRunId === undefined
    ? {}
    : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
  ...(command.manualContinuationOfRunId === undefined
    ? {}
    : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
  ...(command.usageLimitContinuationOfRunId === undefined
    ? {}
    : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
});

export const pendingRunAttempt = (input: {
  readonly id: OrchestrationV2RunAttempt["id"];
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
  readonly providerThreadId: ProviderThreadId;
  readonly attemptOrdinal: number;
  readonly reason: OrchestrationV2RunAttempt["reason"];
}): OrchestrationV2RunAttempt => ({
  id: input.id,
  runId: input.runId,
  attemptOrdinal: input.attemptOrdinal,
  rootNodeId: input.rootNodeId,
  providerInstanceId: input.providerInstanceId,
  providerThreadId: input.providerThreadId,
  providerTurnId: null,
  reason: input.reason,
  status: "pending",
  startedAt: null,
  completedAt: null,
});

export const pendingRootNode = (input: {
  readonly id: NodeId;
  readonly threadId: OrchestrationV2Run["threadId"];
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId;
  readonly checkpointScopeId: OrchestrationV2ExecutionNode["checkpointScopeId"];
}): OrchestrationV2ExecutionNode => ({
  id: input.id,
  threadId: input.threadId,
  runId: input.runId,
  parentNodeId: null,
  rootNodeId: input.id,
  kind: "root_turn",
  status: "pending",
  countsForRun: true,
  providerThreadId: input.providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: input.checkpointScopeId,
  startedAt: null,
  completedAt: null,
});

/** The first attempt, root node and user message every dispatched run starts with. */
export const buildRunStart = (input: {
  readonly command: RunStartCommand;
  readonly runId: RunId;
  readonly attemptId: OrchestrationV2RunAttempt["id"];
  readonly rootNodeId: NodeId;
  readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
  readonly providerThreadId: ProviderThreadId;
  readonly checkpointScopeId: OrchestrationV2ExecutionNode["checkpointScopeId"];
  readonly text: string;
  readonly followsThreadSelection: boolean;
  readonly delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"];
  readonly notification: OrchestrationV2ConversationMessage["notification"];
  readonly now: DateTime.Utc;
}) => {
  const { command, runId, rootNodeId, now } = input;
  const attempt = pendingRunAttempt({
    id: input.attemptId,
    runId,
    rootNodeId,
    providerInstanceId: input.providerInstanceId,
    providerThreadId: input.providerThreadId,
    attemptOrdinal: 1,
    reason: "initial",
  });
  const rootNode = pendingRootNode({
    id: rootNodeId,
    threadId: command.threadId,
    runId,
    providerThreadId: input.providerThreadId,
    checkpointScopeId: input.checkpointScopeId,
  });
  const message: OrchestrationV2ConversationMessage = {
    ...messageProvenanceFields(command),
    ...(input.followsThreadSelection ? { followsThreadSelection: true as const } : {}),
    id: command.messageId,
    threadId: command.threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    ...(command.context ? { context: command.context } : {}),
    ...(command.suppressedRosterIds === undefined
      ? {}
      : { suppressedRosterIds: command.suppressedRosterIds }),
    attachments: command.attachments,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
    ...(input.notification === undefined ? {} : { notification: input.notification }),
  };
  return { attempt, rootNode, message };
};

export const emitRunStart = Effect.fnUntraced(function* (
  emit: ReturnType<OrchestratorCore["emit"]>,
  input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly rootNode: OrchestrationV2ExecutionNode;
    readonly checkpointScope: OrchestrationV2CheckpointScope | null;
    readonly now: DateTime.Utc;
  },
) {
  const { attempt, rootNode, checkpointScope, now } = input;
  const event = {
    threadId: rootNode.threadId,
    runId: attempt.runId,
    nodeId: rootNode.id,
    providerInstanceId: attempt.providerInstanceId,
    occurredAt: now,
  };
  yield* emit({ ...event, type: "run-attempt.created", payload: attempt });
  yield* emit({ ...event, type: "node.updated", payload: rootNode });
  if (checkpointScope !== null) {
    yield* emit({ ...event, type: "checkpoint-scope.created", payload: checkpointScope });
  }
});

/** The completed user turn item that records a started run's prompt. */
export const userTurnItemFields = (input: {
  readonly command: RunStartCommand;
  readonly text: string;
}) => ({
  type: "user_message" as const,
  messageId: input.command.messageId,
  inputIntent: "turn_start" as const,
  text: input.text,
  ...(input.command.context ? { context: input.command.context } : {}),
  attachments: input.command.attachments,
});
