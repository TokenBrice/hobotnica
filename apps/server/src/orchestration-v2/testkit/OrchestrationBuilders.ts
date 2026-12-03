import {
  EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@hobotnica/contracts";

/** Keys a builder fills when the caller leaves them out; every other field stays required. */
type WithDefaults<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

type ThreadDefaultKey =
  | "createdBy"
  | "creationSource"
  | "providerInstanceId"
  | "runtimeMode"
  | "interactionMode"
  | "branch"
  | "worktreePath"
  | "activeProviderThreadId"
  | "lineage"
  | "forkedFrom"
  | "updatedAt"
  | "archivedAt"
  | "settledOverride"
  | "settledAt"
  | "lastVisitedAt"
  | "deletedAt";

/** A root thread created by a person on the web, unarchived and never visited. */
export const threadFixture = (
  input: WithDefaults<OrchestrationV2AppThread, ThreadDefaultKey>,
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: input.modelSelection.instanceId,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.id },
  forkedFrom: null,
  updatedAt: input.createdAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...input,
});

type RunDefaultKey =
  | "ordinal"
  | "providerInstanceId"
  | "providerThreadId"
  | "rootNodeId"
  | "activeAttemptId"
  | "startedAt"
  | "completedAt"
  | "contextHandoffId";

/** A first run on the selection's instance with no provider thread, node, or attempt yet. */
export const runFixture = (
  input: WithDefaults<OrchestrationV2Run, RunDefaultKey>,
): OrchestrationV2Run => ({
  ordinal: 1,
  providerInstanceId: input.modelSelection.instanceId,
  providerThreadId: null,
  rootNodeId: null,
  activeAttemptId: null,
  startedAt: null,
  completedAt: null,
  contextHandoffId: null,
  ...input,
});

type MessageDefaultKey =
  | "runId"
  | "nodeId"
  | "role"
  | "attachments"
  | "streaming"
  | "createdBy"
  | "creationSource"
  | "updatedAt";

/** A settled user message from the web with no attachments. */
export const messageFixture = (
  input: WithDefaults<OrchestrationV2ConversationMessage, MessageDefaultKey>,
): OrchestrationV2ConversationMessage => ({
  runId: null,
  nodeId: null,
  role: "user",
  attachments: [],
  streaming: false,
  createdBy: "user",
  creationSource: "web",
  updatedAt: input.createdAt,
  ...input,
});

type SubagentDefaultKey =
  | "providerThreadId"
  | "childThreadId"
  | "nativeTaskRef"
  | "title"
  | "model"
  | "result"
  | "startedAt"
  | "completedAt";

/** A delegated task with no provider thread, child, native reference, or result yet. */
export const subagentFixture = (
  input: WithDefaults<OrchestrationV2Subagent, SubagentDefaultKey>,
): OrchestrationV2Subagent => ({
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  title: null,
  model: null,
  result: null,
  startedAt: null,
  completedAt: null,
  ...input,
});

type ProviderThreadDefaultKey =
  | "providerSessionId"
  | "ownerNodeId"
  | "nativeThreadRef"
  | "nativeConversationHeadRef"
  | "firstRunOrdinal"
  | "lastRunOrdinal"
  | "handoffIds"
  | "forkedFrom"
  | "updatedAt";

/** A provider thread with no session, owner, native references, runs, or handoffs yet. */
export const providerThreadFixture = (
  input: WithDefaults<OrchestrationV2ProviderThread, ProviderThreadDefaultKey>,
): OrchestrationV2ProviderThread => ({
  providerSessionId: null,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  updatedAt: input.createdAt,
  ...input,
});

type TurnItemDefaultKey =
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "title";
type TurnItemOf<T extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: T }
>;

/** A turn item with no provider references, parent, or title. */
export const turnItemFixture = <T extends OrchestrationV2TurnItem["type"]>(
  input: { readonly type: T } & WithDefaults<TurnItemOf<T>, TurnItemDefaultKey>,
): TurnItemOf<T> =>
  ({
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    ...input,
  }) as TurnItemOf<T>;

type EventOf<T extends OrchestrationV2DomainEvent["type"]> = Extract<
  OrchestrationV2DomainEvent,
  { readonly type: T }
>;
/** The event id is a plain string and the thread defaults to the payload's thread. */
type EventInput<T extends OrchestrationV2DomainEvent["type"]> = Omit<
  EventOf<T>,
  "type" | "id" | "threadId"
> & {
  readonly id: string;
  readonly threadId?: ThreadId;
};

const payloadThreadId = (payload: object): ThreadId =>
  "threadId" in payload
    ? (payload.threadId as ThreadId)
    : ((payload as OrchestrationV2AppThread).id as ThreadId);

const event =
  <T extends OrchestrationV2DomainEvent["type"]>(type: T) =>
  ({ id, threadId, ...rest }: EventInput<T>): EventOf<T> =>
    ({
      id: EventId.make(id),
      type,
      threadId: threadId ?? payloadThreadId(rest.payload),
      ...rest,
    }) as unknown as EventOf<T>;

export const events = {
  threadCreated: event("thread.created"),
  runCreated: event("run.created"),
  runUpdated: event("run.updated"),
  messageUpdated: event("message.updated"),
  turnItemUpdated: event("turn-item.updated"),
  nodeUpdated: event("node.updated"),
  subagentUpdated: event("subagent.updated"),
  providerThreadUpdated: event("provider-thread.updated"),
  providerTurnUpdated: event("provider-turn.updated"),
  runtimeRequestUpdated: event("runtime-request.updated"),
};

type CommandOf<T extends OrchestrationV2Command["type"]> = Extract<
  OrchestrationV2Command,
  { readonly type: T }
>;
type ThreadCreateCommand = CommandOf<"thread.create">;
type MessageDispatchCommand = CommandOf<"message.dispatch">;
type ThreadCreateDefaultKey =
  | "createdBy"
  | "creationSource"
  | "runtimeMode"
  | "interactionMode"
  | "branch"
  | "worktreePath";
type MessageDispatchDefaultKey = "createdBy" | "creationSource" | "attachments" | "dispatchMode";

export const commands = {
  /** A person's web thread in full access and default interaction, with no branch or worktree. */
  threadCreate: (
    input: WithDefaults<Omit<ThreadCreateCommand, "type">, ThreadCreateDefaultKey>,
  ): ThreadCreateCommand => ({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...input,
  }),
  /** A person's web message with no attachments that starts immediately. */
  messageDispatch: (
    input: WithDefaults<Omit<MessageDispatchCommand, "type">, MessageDispatchDefaultKey>,
  ): MessageDispatchCommand =>
    ({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...input,
    }) as MessageDispatchCommand,
};
