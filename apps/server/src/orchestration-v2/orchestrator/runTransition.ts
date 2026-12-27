import type {
  CommandId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type {
  OrchestrationEffectRequestV2,
  PendingOrchestrationEffectV2,
} from "../EffectOutbox.ts";
import { makeRootRunScope } from "../RunScope.ts";
import { resolveRuntimeCwd } from "../RuntimePolicy.ts";
import type { OrchestratorServices } from "./context.ts";
import { OrchestratorProviderAdapterError } from "./errors.ts";
import { WORKSPACE_PREPARATION_INPUT } from "./helpers.ts";

type IdAllocator = OrchestratorServices["idAllocator"];
export type NewDomainEvent = Omit<OrchestrationV2DomainEvent, "id">;

/** The run an event belongs to. Spread it into the event. */
export interface RunEventScope {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly occurredAt: DateTime.Utc;
}

interface RunItemOwner {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
}

export const mapAdapterError = (commandId: CommandId, providerInstanceId: ProviderInstanceId) =>
  Effect.mapError(
    (cause: unknown) =>
      new OrchestratorProviderAdapterError({ commandId, providerInstanceId, cause }),
  );

export const appendEffects = (
  effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ...added: ReadonlyArray<PendingOrchestrationEffectV2>
) => Ref.update(effects, (existing) => [...existing, ...added]);

/** The checkpoint scope for a run's root node, in the policy's folder or else `fallbackCwd`. */
export const makeRunRootScope = Effect.fnUntraced(function* (
  services: Pick<OrchestratorServices, "idAllocator" | "runtimePolicy">,
  input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly runId: RunId;
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
    readonly fallbackCwd: string;
    readonly now: DateTime.Utc;
  },
) {
  const cwd = yield* resolveRuntimeCwd(services.runtimePolicy, {
    thread: input.thread,
    modelSelection: input.modelSelection,
  });
  return yield* makeRootRunScope({
    idAllocator: services.idAllocator,
    threadId: input.thread.id,
    runId: input.runId,
    rootNodeId: input.rootNodeId,
    providerThreadId: input.providerThreadId,
    cwd: cwd ?? input.fallbackCwd,
    createdAt: input.now,
  });
});

/** A provider thread row reserved before its native thread exists. */
export const unloadedProviderThread = (input: {
  readonly idAllocator: IdAllocator;
  readonly driver: OrchestrationV2ProviderThread["driver"];
  /** Stands in for the native thread id until the provider reports one. */
  readonly reservation: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly threadId: ThreadId;
  readonly runOrdinal: number | null;
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread => ({
  id: input.idAllocator.derive.providerThread({
    driver: input.driver,
    nativeThreadId: `pending:${input.reservation}`,
  }),
  driver: input.driver,
  providerInstanceId: input.providerInstanceId,
  providerSessionId: input.providerSessionId,
  appThreadId: input.threadId,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "not_loaded",
  firstRunOrdinal: input.runOrdinal,
  lastRunOrdinal: input.runOrdinal,
  handoffIds: [],
  forkedFrom: input.forkedFrom ?? null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: input.now,
  updatedAt: input.now,
});

/** The common fields of a turn item the server writes itself, finished as it is written. */
export const serverTurnItemFields = (owner: RunItemOwner, now: DateTime.Utc) => ({
  threadId: owner.threadId,
  runId: owner.runId,
  nodeId: owner.nodeId,
  providerThreadId: owner.providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

export const workspacePreparationTurnItem = (input: {
  readonly idAllocator: IdAllocator;
  readonly driver: OrchestrationV2ProviderThread["driver"];
  readonly owner: RunItemOwner;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): OrchestrationV2TurnItem => ({
  ...serverTurnItemFields(input.owner, input.now),
  id: input.idAllocator.derive.turnItemFromProviderItem({
    driver: input.driver,
    nativeItemId: `workspace-preparation:${input.owner.runId}`,
  }),
  ordinal: input.ordinal,
  status: "running",
  title: WORKSPACE_PREPARATION_INPUT,
  completedAt: null,
  type: "command_execution",
  input: WORKSPACE_PREPARATION_INPUT,
});

/** The transcript divider that shows which runs a handoff carried to the new provider. */
export const handoffTurnItem = (input: {
  readonly idAllocator: IdAllocator;
  readonly owner: RunItemOwner;
  readonly handoff: OrchestrationV2ContextHandoff;
  readonly coveredRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly target: ModelSelection;
  readonly title: "Fork context" | "Provider handoff";
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): OrchestrationV2TurnItem => ({
  ...serverTurnItemFields(input.owner, input.now),
  id: input.idAllocator.derive.runSignalTurnItem({
    runId: input.owner.runId,
    signal: `context-handoff:${input.handoff.id}`,
  }),
  ordinal: input.ordinal,
  status: "completed",
  title: input.title,
  type: "handoff",
  contextHandoffId: input.handoff.id,
  fromProviderThreadIds: input.handoff.fromProviderThreadIds,
  toProviderThreadId: input.handoff.toProviderThreadId,
  fromProviderInstanceIds: Array.from(
    new Set(input.coveredRuns.map((run) => run.providerInstanceId)),
  ),
  toProviderInstanceId: input.target.instanceId,
  fromModelSelections: Array.from(
    new Map(
      input.coveredRuns.map(({ modelSelection }) => [
        `${modelSelection.instanceId}\0${modelSelection.model}`,
        modelSelection,
      ]),
    ).values(),
  ),
  toModel: input.target.model,
  strategy: input.handoff.strategy,
  summary: input.handoff.summaryText,
});

/** Moves the thread to a new selection; a new instance is a provider switch. */
export const threadSelectionEvent = (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly modelSelection: ModelSelection;
  readonly switched?: boolean;
  readonly now: DateTime.Utc;
}) => {
  const { thread, modelSelection, now } = input;
  const switched = input.switched ?? thread.providerInstanceId !== modelSelection.instanceId;
  return {
    type: switched
      ? ("thread.provider-switched" as const)
      : ("thread.model-selection-updated" as const),
    threadId: thread.id,
    providerInstanceId: modelSelection.instanceId,
    occurredAt: now,
    payload: {
      ...thread,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      updatedAt: now,
    },
  };
};

/** Detaching a session records the event and asks the outbox to release the process. */
export const sessionDetachment = (input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly session: OrchestrationV2ProviderSession;
  readonly reason: string;
  readonly now: DateTime.Utc;
}) => {
  const { commandId, threadId, session, reason, now } = input;
  return {
    event: {
      type: "provider-session.detached" as const,
      threadId,
      driver: session.driver,
      providerInstanceId: session.providerInstanceId,
      occurredAt: now,
      payload: { providerSessionId: session.id, detachedAt: now, reason },
    },
    effect: {
      id: `effect:${commandId}:provider-session.detach:${session.id}`,
      commandId,
      threadId,
      request: {
        type: "provider-session.detach" as const,
        providerSessionId: session.id,
        detail: reason,
      },
    },
  };
};

export const providerTurnStartEffect = (
  command: { readonly commandId: CommandId; readonly threadId: ThreadId },
  runId: RunId,
): PendingOrchestrationEffectV2 => ({
  id: `effect:${command.commandId}:provider-turn.start:${runId}`,
  commandId: command.commandId,
  threadId: command.threadId,
  request: { type: "provider-turn.start", runId },
});

export const providerTurnInterruptEffect = (
  command: { readonly commandId: CommandId; readonly threadId: ThreadId },
  target: Omit<
    Extract<OrchestrationEffectRequestV2, { readonly type: "provider-turn.interrupt" }>,
    "type"
  >,
): PendingOrchestrationEffectV2 => ({
  id: `effect:${command.commandId}:provider-turn.interrupt:${target.providerTurnId}`,
  commandId: command.commandId,
  threadId: command.threadId,
  request: { type: "provider-turn.interrupt", ...target },
});

/** Ends the attempt and root node of a run whose provider turn never started. */
export const unstartedRunEndEvents = (
  scope: RunEventScope,
  run: {
    readonly attempt: OrchestrationV2RunAttempt | undefined;
    readonly rootNode: OrchestrationV2ExecutionNode;
  },
  status: "failed" | "interrupted",
) => {
  const end = { status, completedAt: scope.occurredAt };
  return [
    ...(run.attempt === undefined
      ? []
      : [
          {
            ...scope,
            type: "run-attempt.updated" as const,
            payload: { ...run.attempt, ...end },
          },
        ]),
    { ...scope, type: "node.updated" as const, payload: { ...run.rootNode, ...end } },
  ];
};
