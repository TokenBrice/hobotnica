import {
  CommandId,
  type EventId,
  type NodeId,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderTurnId,
  type RunAttemptId,
  type ThreadId,
  type TurnItemId,
} from "@hobotnica/contracts";
import {
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@hobotnica/provider-core/server/failure";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { PROVIDER_STOP_REASON_SIGNAL } from "@hobotnica/provider-core/server/subagentProjection";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type * as EventSink from "./EventSink.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import {
  childTurnsContinue,
  isOpenExecutionNodeStatus,
  isSettledSubagentStatus,
  isSettledTurnItemStatus,
  isTerminalProviderTurnStatus,
  type ProviderEventRoutingState,
  type ProviderTerminalEvent,
} from "./providerEventRouting.ts";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import { userFacingDatabaseErrorMessage } from "./UserFacingErrors.ts";

/**
 * Clients send Stop without a reason; server callers acting for an agent
 * always set one, so a missing reason means a person stopped the run.
 */
export const USER_STOP_REASON = "Stopped by user";

export class RunExecutionIngestError extends Schema.TaggedError<RunExecutionIngestError>()(
  "RunExecutionIngestError",
  {
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while ingesting orchestration V2 run execution ${this.runId}.`;
  }
}

const isRunExecutionIngestError = Schema.is(RunExecutionIngestError);
const isProviderEventStreamError = Schema.is(ProviderAdapter.ProviderAdapterEventStreamError);

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;

// Tool calls that only a live provider process can end.
export const processBoundToolCallTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
]);

export type OpenRunOwnedSubagentProjection = {
  readonly subagents: ReadonlyMap<NodeId, OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyMap<NodeId, SubagentTurnItem>;
  readonly childTurnItems: ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>;
  readonly nodes: ReadonlyMap<NodeId, OrchestrationV2ExecutionNode>;
  readonly linkedChildThreadIds: ReadonlySet<ThreadId>;
};

export type UnsettledWork = {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
};

type RunOwnedSubagentTerminalStatus = Extract<
  OrchestrationV2Subagent["status"],
  "interrupted" | "failed" | "cancelled"
>;

function isRunOwnedSubagentTerminalStatus(
  status: ProviderTerminalEvent["status"],
): status is RunOwnedSubagentTerminalStatus {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

export function emptyOpenRunOwnedSubagentProjection(): OpenRunOwnedSubagentProjection {
  return {
    subagents: new Map(),
    turnItems: new Map(),
    childTurnItems: new Map(),
    nodes: new Map(),
    linkedChildThreadIds: new Set(),
  };
}

export function withLinkedChildThreadId(
  current: OpenRunOwnedSubagentProjection,
  childThreadId: ThreadId | null,
): OpenRunOwnedSubagentProjection {
  if (childThreadId === null || current.linkedChildThreadIds.has(childThreadId)) {
    return current;
  }
  const linkedChildThreadIds = new Set(current.linkedChildThreadIds);
  linkedChildThreadIds.add(childThreadId);
  return { ...current, linkedChildThreadIds };
}

export const cascadeTerminalizeRunOwnedSubagents = Effect.fn(
  "RunExecutionService.cascadeTerminalizeRunOwnedSubagents",
)(function* (input: {
  readonly run: OrchestrationV2Run;
  readonly open: OpenRunOwnedSubagentProjection;
  readonly status: RunOwnedSubagentTerminalStatus;
  readonly completedAt: DateTime.Utc;
  readonly allocateEventId: () => Effect.Effect<EventId, IdAllocator.IdAllocatorV2AllocationError>;
}): Effect.fn.Return<
  ReadonlyArray<OrchestrationV2DomainEvent>,
  IdAllocator.IdAllocatorV2AllocationError
> {
  const events: Array<OrchestrationV2DomainEvent> = [];
  // Prefer lifetime linkage over currently-open rows: subagent/turn-item
  // snapshots may terminalize before the linked child-thread node settles.
  const childThreadIds = new Set(input.open.linkedChildThreadIds);
  for (const item of [...input.open.subagents.values(), ...input.open.turnItems.values()]) {
    if (item.childThreadId !== null) {
      childThreadIds.add(item.childThreadId);
    }
  }
  const keys = new Set<NodeId>([
    ...input.open.subagents.keys(),
    ...input.open.turnItems.keys(),
    ...input.open.nodes.keys(),
  ]);
  for (const key of keys) {
    const subagent = input.open.subagents.get(key);
    if (subagent !== undefined && !isSettledSubagentStatus(subagent.status)) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        threadId: subagent.threadId,
        runId: input.run.id,
        nodeId: subagent.id,
        driver: subagent.driver,
        providerInstanceId: subagent.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...subagent,
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    const node = input.open.nodes.get(key);
    if (
      node !== undefined &&
      ((node.threadId === input.run.threadId && node.runId === input.run.id) ||
        childThreadIds.has(node.threadId)) &&
      isOpenExecutionNodeStatus(node.status)
    ) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "node.updated",
        threadId: node.threadId,
        runId: node.runId ?? input.run.id,
        nodeId: node.id,
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...node,
          status: input.status,
          completedAt: input.completedAt,
        },
      });
    }
    const turnItem = input.open.turnItems.get(key);
    if (
      turnItem !== undefined &&
      turnItem.runId === input.run.id &&
      !isSettledTurnItemStatus(turnItem.status)
    ) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: turnItem.threadId,
        runId: input.run.id,
        ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...turnItem,
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
  }
  for (const turnItem of input.open.childTurnItems.values()) {
    if (!childThreadIds.has(turnItem.threadId) || isSettledTurnItemStatus(turnItem.status)) {
      continue;
    }
    events.push({
      id: yield* input.allocateEventId(),
      type: "turn-item.updated",
      threadId: turnItem.threadId,
      runId: turnItem.runId ?? input.run.id,
      ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
      providerInstanceId: input.run.providerInstanceId,
      occurredAt: input.completedAt,
      payload: {
        ...turnItem,
        ...("streaming" in turnItem ? { streaming: false } : {}),
        status: input.status,
        completedAt: input.completedAt,
        updatedAt: input.completedAt,
      },
    });
  }
  return events;
});

const interruptLostToolCalls = Effect.fn("RunExecutionService.interruptLostToolCalls")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly toolCalls: Iterable<OrchestrationV2TurnItem>;
    readonly completedAt: DateTime.Utc;
    readonly allocateEventId: () => Effect.Effect<
      EventId,
      IdAllocator.IdAllocatorV2AllocationError
    >;
  }) {
    const events: Array<OrchestrationV2DomainEvent> = [];
    for (const toolCall of input.toolCalls) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: toolCall.threadId,
        runId: toolCall.runId ?? input.run.id,
        ...(toolCall.nodeId === null ? {} : { nodeId: toolCall.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...toolCall,
          status: "interrupted",
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    return events;
  },
);

function finalProviderThreadStatus(
  disposition: ProviderTerminalEvent["threadDisposition"],
): OrchestrationV2ProviderThread["status"] {
  return disposition === "broken" ? "error" : "idle";
}

export interface RunTerminalWriterDeps {
  readonly scope: Scope.Scope;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
}

export interface RootRunSettlementInput {
  readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly checkpointScope: OrchestrationV2CheckpointScope;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly failedProviderTurnId: ProviderTurnId;
  readonly makeFailedTerminalEvent: (
    failure: OrchestrationV2ProviderFailure,
    failureItemOrdinal: number,
  ) => ProviderTerminalEvent;
  readonly refreshAfterTurn: Effect.Effect<void>;
  readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
  readonly hasWorkspaceMoved?: () => Effect.Effect<boolean, never>;
  readonly loadDroppedInlineHandoffs?: () => Effect.Effect<
    ReadonlyArray<OrchestrationV2ContextHandoff>,
    never
  >;
  readonly loadUnsettledWork?: (
    threadId: ThreadId,
    nodeIds: ReadonlyArray<NodeId>,
  ) => Effect.Effect<UnsettledWork, ProjectionStoreV2Error>;
  readonly terminalEvent: Ref.Ref<ProviderTerminalEvent | null>;
  readonly latestTurnItemOrdinal: Ref.Ref<number>;
  readonly latestProviderThread: Ref.Ref<OrchestrationV2ProviderThread>;
  readonly latestRootProviderTurn: Ref.Ref<OrchestrationV2ProviderTurn | null>;
  readonly eventRouting: Ref.Ref<ProviderEventRoutingState>;
  readonly rootRunFinalized: Ref.Ref<boolean>;
  readonly openRunOwnedSubagents: Ref.Ref<OpenRunOwnedSubagentProjection>;
  readonly openRootToolCalls: Set<TurnItemId>;
  readonly onSubagentsTerminalized: () => void;
}

export function makeRunTerminalWriter({ scope, eventSink, idAllocator }: RunTerminalWriterDeps) {
  const writeFinalRunEvents = Effect.fn("RunExecutionService.writeFinalRunEvents")(
    function* (input: {
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly checkpointScope: OrchestrationV2CheckpointScope;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
      readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
      readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
      readonly openRunOwnedSubagents?: OpenRunOwnedSubagentProjection;
      readonly openRunOwnedSubagentsTerminal?: ProviderTerminalEvent;
      // Root turn snapshot written with the run when T3 ends the run itself.
      readonly abandonedProviderTurn?: OrchestrationV2ProviderTurn;
      // Stored root tool calls still open when the provider runtime was lost; nothing else ends them.
      readonly lostToolCalls?: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly restoredHandoffs?: ReadonlyArray<OrchestrationV2ContextHandoff>;
      readonly terminal: ProviderTerminalEvent;
      readonly completedAt?: DateTime.Utc;
      readonly failureItemPersisted: boolean;
      readonly refreshAfterTurn: Effect.Effect<void>;
      readonly writeIfRunCurrent?: {
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: OrchestrationV2Run["status"];
        readonly unlessInterruptRequested?: boolean;
      };
    }) {
      const completedAt = input.completedAt ?? (yield* DateTime.now);
      const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId;
      const finalizedAttempt: OrchestrationV2RunAttempt = {
        ...input.attempt,
        ...(nativeThreadId == null ? {} : { nativeThreadId }),
        status: input.terminal.status,
        completedAt,
      };
      const allocateEventId = () => idAllocator.allocate.event({ threadId: input.run.threadId });
      const buildRestoredHandoffEvents = () =>
        input.terminal.promptDropped === true &&
        input.restoredHandoffs !== undefined &&
        input.restoredHandoffs.length > 0
          ? Effect.forEach(input.restoredHandoffs, (handoff) =>
              Effect.map(allocateEventId(), (id) => ({
                id,
                type: "context-handoff.updated" as const,
                threadId: input.run.threadId,
                runId: input.run.id,
                providerInstanceId: input.run.providerInstanceId,
                occurredAt: completedAt,
                payload: { ...handoff, updatedAt: completedAt },
              })),
            )
          : Effect.succeed([]);
      const shouldFinalizeRun =
        input.shouldFinalizeRun === undefined ? true : yield* input.shouldFinalizeRun();
      if (!shouldFinalizeRun) {
        const restoredHandoffEvents = yield* buildRestoredHandoffEvents();
        const unpairedInterruptEvents =
          input.terminal.status === "interrupted" &&
          (input.hasUnpairedRunInterruptRequest === undefined
            ? false
            : yield* input.hasUnpairedRunInterruptRequest())
            ? [
                {
                  id: yield* allocateEventId(),
                  type: "turn-item.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  nodeId: input.rootNode.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: completedAt,
                  payload: makeInterruptResultTurnItem({
                    idAllocator,
                    run: input.run,
                    rootNode: input.rootNode,
                    providerThread: input.providerThread,
                    reason:
                      input.loadRunInterruptReason === undefined
                        ? undefined
                        : yield* input.loadRunInterruptReason(),
                    completedAt,
                  }),
                },
              ]
            : [];
        const earlyEvents = [...unpairedInterruptEvents, ...restoredHandoffEvents];
        if (earlyEvents.length > 0) {
          yield* eventSink.writeWithEffects({
            effects: [],
            events: earlyEvents,
          });
          yield* input.refreshAfterTurn;
        }
        return { outcome: "stale" as const, status: null };
      }
      const reason =
        input.terminal.status === "interrupted"
          ? ((input.loadRunInterruptReason === undefined
              ? undefined
              : yield* input.loadRunInterruptReason()) ?? input.terminal.reason)
          : undefined;
      const open = input.openRunOwnedSubagents ?? emptyOpenRunOwnedSubagentProjection();
      const hasOpenSubagentProjection =
        open.subagents.size > 0 ||
        open.turnItems.size > 0 ||
        open.childTurnItems.size > 0 ||
        open.nodes.size > 0;
      const subagentTerminal = input.openRunOwnedSubagentsTerminal ?? input.terminal;
      const cascadedSubagentEvents =
        isRunOwnedSubagentTerminalStatus(subagentTerminal.status) &&
        !childTurnsContinue(subagentTerminal) &&
        hasOpenSubagentProjection
          ? yield* cascadeTerminalizeRunOwnedSubagents({
              run: input.run,
              open,
              status: subagentTerminal.status,
              completedAt,
              allocateEventId,
            })
          : [];
      // The run settles now; workspace refresh and delegated wake recovery follow on this thread's effect lane.
      const persistedStatus = input.terminal.status;
      // Omit delegatedCompletion; the startup snapshot must not overwrite newer acknowledgements, successors, or Stop barriers.
      const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } =
        input.run;
      const finalizedRun: OrchestrationV2Run = {
        ...runWithoutDelegatedCompletion,
        status: persistedStatus,
        completedAt,
      };
      const finalizedRootNode: OrchestrationV2ExecutionNode = {
        ...input.rootNode,
        status: persistedStatus,
        completedAt,
        checkpointScopeId: input.checkpointScope.id,
      };
      const finalizedProviderThread: OrchestrationV2ProviderThread = {
        ...input.providerThread,
        status: finalProviderThreadStatus(input.terminal.threadDisposition),
        updatedAt: completedAt,
      };
      const restoredHandoffEvents = yield* buildRestoredHandoffEvents();
      const runEventId = yield* allocateEventId();
      const nodeEventId = yield* allocateEventId();
      const providerThreadEventId = yield* allocateEventId();
      const runFinalizeCommandId = CommandId.make(`command:effect:run.finalize:${input.run.id}`);
      const finalization = {
        effects:
          input.terminal.status === "completed" ||
          input.terminal.status === "interrupted" ||
          input.terminal.status === "cancelled" ||
          input.terminal.status === "failed"
            ? [
                {
                  id: `effect:run.finalize:${input.run.id}`,
                  commandId: runFinalizeCommandId,
                  threadId: input.run.threadId,
                  request: {
                    type: "run.finalize" as const,
                    runId: input.run.id,
                    scopeId: input.checkpointScope.id,
                  },
                },
              ]
            : [],
        events: [
          ...cascadedSubagentEvents,
          ...(yield* interruptLostToolCalls({
            run: input.run,
            toolCalls: input.lostToolCalls ?? [],
            completedAt,
            allocateEventId,
          })),
          ...(input.abandonedProviderTurn === undefined
            ? []
            : [
                {
                  id: yield* allocateEventId(),
                  type: "provider-turn.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  nodeId: input.rootNode.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: completedAt,
                  payload: input.abandonedProviderTurn,
                },
              ]),
          {
            id: yield* allocateEventId(),
            type: "run-attempt.updated" as const,
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.rootNode.id,
            providerInstanceId: input.run.providerInstanceId,
            occurredAt: completedAt,
            payload: finalizedAttempt,
          },
          ...(input.terminal.status === "interrupted"
            ? [
                {
                  id: yield* allocateEventId(),
                  type: "turn-item.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  nodeId: input.rootNode.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: completedAt,
                  payload: makeInterruptResultTurnItem({
                    idAllocator,
                    run: input.run,
                    rootNode: input.rootNode,
                    providerThread: input.providerThread,
                    reason,
                    completedAt,
                  }),
                },
              ]
            : []),
          // Codex reports a hook that stops the turn as completed; keep its reason visible.
          ...(input.terminal.status === "completed" && input.terminal.reason !== undefined
            ? [
                {
                  id: yield* allocateEventId(),
                  type: "turn-item.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  nodeId: input.rootNode.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: completedAt,
                  payload: {
                    id: idAllocator.derive.runSignalTurnItem({
                      runId: input.run.id,
                      signal: PROVIDER_STOP_REASON_SIGNAL,
                    }),
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerThreadId: input.providerThread.id,
                    providerTurnId: input.rootNode.providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: input.run.ordinal * 100 + 98,
                    status: "completed" as const,
                    title: "Stopped by the provider",
                    startedAt: completedAt,
                    completedAt,
                    updatedAt: completedAt,
                    type: "system_notice" as const,
                    level: "warning" as const,
                    message: input.terminal.reason,
                  },
                },
              ]
            : []),
          ...(input.terminal.status === "failed" && !input.failureItemPersisted
            ? [
                {
                  id: yield* allocateEventId(),
                  type: "turn-item.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  nodeId: input.rootNode.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: completedAt,
                  payload: makeProviderFailureTurnItem({
                    ...(input.terminal.failureItemId === undefined
                      ? {}
                      : { id: input.terminal.failureItemId }),
                    driver: input.terminal.driver,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerThreadId: input.terminal.providerThreadId,
                    providerTurnId: input.terminal.providerTurnId,
                    itemOrdinal: input.terminal.failureItemOrdinal,
                    failure: input.terminal.failure,
                    occurredAt: completedAt,
                  }),
                },
              ]
            : []),
          {
            id: runEventId,
            type: "run.updated",
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.rootNode.id,
            providerInstanceId: input.run.providerInstanceId,
            occurredAt: completedAt,
            payload: finalizedRun,
          },
          {
            id: nodeEventId,
            type: "node.updated",
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.rootNode.id,
            providerInstanceId: input.run.providerInstanceId,
            occurredAt: completedAt,
            payload: finalizedRootNode,
          },
          {
            id: providerThreadEventId,
            type: "provider-thread.updated",
            threadId: input.run.threadId,
            providerInstanceId: input.run.providerInstanceId,
            occurredAt: completedAt,
            payload: finalizedProviderThread,
          },
          ...restoredHandoffEvents,
        ],
      } satisfies Parameters<typeof eventSink.writeWithEffects>[0];
      if (input.writeIfRunCurrent !== undefined) {
        const result = yield* eventSink.writeIfRunCurrent({
          threadId: input.run.threadId,
          runId: input.run.id,
          activeAttemptId: input.writeIfRunCurrent.activeAttemptId,
          expectedStatus: input.writeIfRunCurrent.expectedStatus,
          ...(input.writeIfRunCurrent.unlessInterruptRequested === true
            ? {
                unlessInterruptRequested: {
                  requestId: idAllocator.derive.runSignalTurnItem({
                    runId: input.run.id,
                    signal: "interrupt-request",
                  }),
                  resultId: idAllocator.derive.runSignalTurnItem({
                    runId: input.run.id,
                    signal: "interrupt-result",
                  }),
                },
              }
            : {}),
          events: finalization.events,
          effects: finalization.effects,
        });
        if (!result.committed) {
          if (result.interruptRequested === true) {
            return { outcome: "interrupt_requested" as const, status: null };
          }
          if (restoredHandoffEvents.length > 0) {
            yield* eventSink.writeWithEffects({
              effects: [],
              events: restoredHandoffEvents,
            });
            yield* input.refreshAfterTurn;
          }
          return { outcome: "stale" as const, status: null };
        }
      } else {
        yield* eventSink.writeWithEffects(finalization);
      }
      yield* input.refreshAfterTurn;
      return { outcome: "committed" as const, status: persistedStatus };
    },
  );

  const persistRunFailure = Effect.fn("RunExecutionService.persistRunFailure")(function* (
    input: Parameters<typeof writeFinalRunEvents>[0] & {
      readonly writeIfRunCurrent: {
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: "running";
      };
    },
  ) {
    const completedAt = input.completedAt ?? (yield* DateTime.now);
    let nextRetryWarningAt = completedAt;
    yield* writeFinalRunEvents({ ...input, completedAt }).pipe(
      // Storage failures can be defects; retry both failure channels.
      Effect.catchCause((writeCause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(writeCause)) {
            return yield* Effect.failCause(writeCause);
          }
          const now = yield* DateTime.now;
          if (DateTime.isGreaterThanOrEqualTo(now, nextRetryWarningAt)) {
            yield* Effect.logWarning("orchestration V2 run failure finalization retry", {
              runId: input.run.id,
              attemptId: input.attempt.id,
              cause: writeCause,
            });
            // Persistent storage failures must not flood the same disk.
            nextRetryWarningAt = DateTime.add(now, { minutes: 10 });
          }
          return yield* Effect.fail(writeCause);
        }),
      ),
      Effect.retry({
        schedule: Schedule.exponential("1 second").pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Duration.min(duration, Duration.seconds(30))),
          ),
        ),
      }),
      // Startup may cancel the consumer and fail its own terminal
      // write. Only service shutdown or the atomic gate ends recovery.
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    );
  });

  const makeRootRunSettlement = (input: RootRunSettlementInput) => {
    const workspaceHandedOff = Effect.suspend(() =>
      input.shouldFinalizeRun === undefined || input.hasWorkspaceMoved === undefined
        ? Effect.succeed(false)
        : input.hasWorkspaceMoved(),
    );

    const finalizeRootRun = Effect.fn("RunExecutionService.finalizeRootRun")(function* (
      terminal: ProviderTerminalEvent,
      abandonedProviderTurn?: OrchestrationV2ProviderTurn,
    ) {
      if (yield* Ref.get(input.rootRunFinalized)) {
        return;
      }
      const providerThread = yield* Ref.get(input.latestProviderThread);
      const openSubagents = yield* Ref.get(input.openRunOwnedSubagents);
      const writeTerminal = Effect.fnUntraced(
        function* (settledTerminal: ProviderTerminalEvent) {
          const restoredHandoffs =
            settledTerminal.promptDropped === true && input.loadDroppedInlineHandoffs !== undefined
              ? yield* input.loadDroppedInlineHandoffs()
              : undefined;
          return yield* writeFinalRunEvents({
            run: input.run,
            rootNode: input.rootNode,
            checkpointScope: input.checkpointScope,
            providerThread,
            attempt: input.attempt,
            ...(input.shouldFinalizeRun === undefined
              ? {}
              : {
                  shouldFinalizeRun: input.shouldFinalizeRun,
                  // Stop may commit between the ownership read and this terminal write.
                  // Refuse `completed` transactionally if an unpaired Stop request exists.
                  writeIfRunCurrent: {
                    activeAttemptId: input.attempt.id,
                    expectedStatus: "running" as const,
                    unlessInterruptRequested: settledTerminal.status === "completed",
                  },
                }),
            ...(input.hasUnpairedRunInterruptRequest === undefined
              ? {}
              : {
                  hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
                }),
            ...(input.loadRunInterruptReason === undefined
              ? {}
              : { loadRunInterruptReason: input.loadRunInterruptReason }),
            openRunOwnedSubagents: openSubagents,
            openRunOwnedSubagentsTerminal:
              settledTerminal.status === "interrupted" ? settledTerminal : terminal,
            ...(abandonedProviderTurn === undefined ? {} : { abandonedProviderTurn }),
            ...(restoredHandoffs === undefined ? {} : { restoredHandoffs }),
            terminal: settledTerminal,
            failureItemPersisted: settledTerminal.status === "failed",
            refreshAfterTurn: input.refreshAfterTurn,
          });
        },
        (effect) =>
          effect.pipe(
            Effect.mapError((cause) => new RunExecutionIngestError({ runId: input.run.id, cause })),
          ),
      );
      // A completed write refuses in the same SQLite transaction as an unpaired Stop request,
      // so a racing Stop stays authoritative and settles atomically as interrupted.
      const handedOff = terminal.status === "interrupted" && (yield* workspaceHandedOff);
      let effectiveTerminal = terminal;
      if (handedOff) {
        if ((yield* writeTerminal({ ...terminal, status: "completed" })).outcome !== "committed") {
          yield* writeTerminal(terminal);
        }
      } else if (terminal.status === "completed") {
        const firstAttempt = yield* writeTerminal(terminal);
        if (firstAttempt.outcome === "interrupt_requested") {
          const { reason: _completedReason, ...withoutReason } = terminal;
          const interruptedTerminal: ProviderTerminalEvent = {
            ...withoutReason,
            status: "interrupted",
            reason: USER_STOP_REASON,
          };
          const retryResult = yield* writeTerminal(interruptedTerminal);
          effectiveTerminal =
            retryResult.status === "interrupted" || retryResult.outcome === "stale"
              ? interruptedTerminal
              : terminal;
        }
      } else {
        yield* writeTerminal(terminal);
      }
      if (effectiveTerminal !== terminal) {
        yield* Ref.set(input.terminalEvent, effectiveTerminal);
      }
      if (
        isRunOwnedSubagentTerminalStatus(effectiveTerminal.status) &&
        !childTurnsContinue(effectiveTerminal)
      ) {
        yield* Ref.set(input.openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
        input.onSubagentsTerminalized();
      }
      yield* Ref.set(input.rootRunFinalized, true);
    });

    // The stored rows of the work this run still tracks as open on the given threads.
    const loadTrackedWork = Effect.fn("RunExecutionService.loadTrackedWork")(function* (
      threadIds: Iterable<ThreadId>,
    ) {
      const open = yield* Ref.get(input.openRunOwnedSubagents);
      const subagents = new Map<NodeId, OrchestrationV2Subagent>();
      const nodes = new Map<NodeId, OrchestrationV2ExecutionNode>();
      const turnItems = new Map<TurnItemId, OrchestrationV2TurnItem>();
      if (input.loadUnsettledWork === undefined) return { subagents, nodes, turnItems };
      const trackedItemIds = new Set<TurnItemId>([
        ...input.openRootToolCalls.keys(),
        ...open.childTurnItems.keys(),
        ...[...open.turnItems.values()].map((item) => item.id),
      ]);
      for (const threadId of new Set(threadIds)) {
        const stored = yield* input.loadUnsettledWork(
          threadId,
          [...open.nodes.values(), ...open.subagents.values()]
            .filter((record) => record.threadId === threadId)
            .map((record) => record.id),
        );
        for (const subagent of stored.subagents) {
          if (open.subagents.has(subagent.id) && !isSettledSubagentStatus(subagent.status)) {
            subagents.set(subagent.id, subagent);
          }
        }
        for (const node of stored.nodes) {
          if (open.nodes.has(node.id) && isOpenExecutionNodeStatus(node.status)) {
            nodes.set(node.id, node);
          }
        }
        for (const item of stored.turnItems) {
          if (trackedItemIds.has(item.id) && !isSettledTurnItemStatus(item.status)) {
            turnItems.set(item.id, item);
          }
        }
      }
      return { subagents, nodes, turnItems };
    });

    const loadLostRootToolCalls = loadTrackedWork([input.run.threadId]).pipe(
      Effect.map(({ turnItems }) =>
        [...turnItems.values()].filter((item) => input.openRootToolCalls.has(item.id)),
      ),
    );

    // Subagents and tool calls that outlived the root run die with the provider runtime. Stop
    // can settle them meanwhile, so each write holds only while its stored row is unchanged.
    const endWorkLostAfterRootRun = Effect.fn("RunExecutionService.endWorkLostAfterRootRun")(
      function* (completedAt: DateTime.Utc) {
        const allocateEventId = () => idAllocator.allocate.event({ threadId: input.run.threadId });
        const open = yield* Ref.get(input.openRunOwnedSubagents);
        const stored = yield* loadTrackedWork([
          input.run.threadId,
          ...[
            ...open.subagents.values(),
            ...open.nodes.values(),
            ...open.childTurnItems.values(),
          ].map((record) => record.threadId),
        ]);
        for (const subagent of stored.subagents.values()) {
          const subagentItemId = open.turnItems.get(subagent.id)?.id;
          const subagentItem =
            subagentItemId === undefined ? undefined : stored.turnItems.get(subagentItemId);
          const events = yield* cascadeTerminalizeRunOwnedSubagents({
            run: input.run,
            open: {
              subagents: new Map([[subagent.id, subagent]]),
              turnItems: new Map(
                subagentItem?.type === "subagent" ? [[subagent.id, subagentItem]] : [],
              ),
              childTurnItems: new Map(
                [...stored.turnItems].filter(
                  ([id, item]) =>
                    open.childTurnItems.has(id) && item.threadId === subagent.childThreadId,
                ),
              ),
              nodes: new Map(
                [...stored.nodes].filter(
                  ([id, node]) => id === subagent.id || node.threadId === subagent.childThreadId,
                ),
              ),
              linkedChildThreadIds: new Set(
                subagent.childThreadId === null ? [] : [subagent.childThreadId],
              ),
            },
            status: "failed",
            completedAt,
            allocateEventId,
          });
          yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
        }
        for (const toolCall of stored.turnItems.values()) {
          if (!input.openRootToolCalls.has(toolCall.id)) continue;
          yield* eventSink.writeIfTurnItemUnchanged({
            expected: toolCall,
            events: yield* interruptLostToolCalls({
              run: input.run,
              toolCalls: [toolCall],
              completedAt,
              allocateEventId,
            }),
          });
        }
        yield* Ref.set(input.openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
        input.openRootToolCalls.clear();
      },
      (effect) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning(
                "orchestration V2 failed to end work lost with the provider runtime",
                { runId: input.run.id, cause },
              ),
          ),
        ),
    );

    const handleIngestionFailure = Effect.fnUntraced(function* (
      cause: Cause.Cause<RunExecutionIngestError>,
    ) {
      const completedAt = yield* DateTime.now;
      const routing = yield* Ref.get(input.eventRouting);
      const rootProviderTurn = yield* Ref.get(input.latestRootProviderTurn);
      const squashed = Cause.squash(cause);
      // An exclusive session closes when its thread detaches, and no terminal
      // follows. The process is gone, so a handoff settles here with no interrupt.
      if (
        isRunExecutionIngestError(squashed) &&
        isProviderEventStreamError(squashed.cause) &&
        squashed.cause.detachedThreadId === input.run.threadId &&
        (yield* workspaceHandedOff)
      ) {
        const handedOff = yield* finalizeRootRun(
          {
            type: "turn.terminal",
            driver: input.providerThread.driver,
            providerThreadId: input.providerThread.id,
            providerTurnId: routing.rootProviderTurnId ?? input.failedProviderTurnId,
            runOrdinal: input.run.ordinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
          rootProviderTurn === null || isTerminalProviderTurnStatus(rootProviderTurn.status)
            ? undefined
            : { ...rootProviderTurn, status: "interrupted", completedAt },
        ).pipe(
          Effect.as(true),
          Effect.catchCauseIf(
            (settleCause) => !Cause.hasInterruptsOnly(settleCause),
            (settleCause) =>
              Effect.logWarning(
                "orchestration V2 failed to settle a run after its workspace handoff",
                { runId: input.run.id, cause: settleCause },
              ).pipe(Effect.as(false)),
          ),
        );
        if (handedOff) {
          // Its tool calls, the handoff's own among them, died with that process.
          yield* endWorkLostAfterRootRun(completedAt);
          return;
        }
      }
      yield* Effect.logWarning("orchestration V2 provider event ingestion failed", {
        runId: input.run.id,
        cause,
      });
      // An adapter fails its stream when its runtime is gone. A failed write, or a session T3
      // released or saw end, leaves work that can still report or that the releaser settles.
      const runtimeLost =
        isRunExecutionIngestError(squashed) &&
        isProviderEventStreamError(squashed.cause) &&
        squashed.cause.raisedByT3 !== true;
      if (yield* Ref.get(input.rootRunFinalized)) {
        if (runtimeLost) yield* endWorkLostAfterRootRun(completedAt);
        return;
      }
      const providerThread = yield* Ref.get(input.latestProviderThread);
      // Stop background work too; the failed consumer cannot persist terminal events.
      const abandonedProviderTurn =
        routing.rootProviderTurnId !== null && !routing.rootTurnEnded
          ? yield* input.session
              .interruptTurn({
                providerThread,
                providerTurnId: routing.rootProviderTurnId,
                requestRuntimeRestart: true,
              })
              .pipe(
                Effect.as(true),
                // An adapter whose session scope is closing exits interrupted. That is
                // its fiber, not this one: Effect never hands a fiber its own interrupt.
                Effect.catchCause((interruptCause) =>
                  Effect.logWarning(
                    "orchestration V2 failed to interrupt turn after ingestion failure",
                    { runId: input.run.id, cause: interruptCause },
                  ).pipe(Effect.as(false)),
                ),
                // A failed interrupt leaves the stored turn running so the next start
                // retries it. The snapshot is cached before it is published, so it may
                // not be stored: replay a terminal one as-is.
                Effect.map((interrupted) =>
                  !interrupted || rootProviderTurn === null
                    ? null
                    : isTerminalProviderTurnStatus(rootProviderTurn.status)
                      ? rootProviderTurn
                      : {
                          ...rootProviderTurn,
                          status: "interrupted" as const,
                          completedAt,
                        },
                ),
              )
          : null;
      const latestItemOrdinal = yield* Ref.get(input.latestTurnItemOrdinal);
      const openSubagents = yield* Ref.get(input.openRunOwnedSubagents);
      const droppedPrompt =
        (yield* Ref.get(input.terminalEvent))?.promptDropped === true ||
        rootProviderTurn?.promptDropped === true;
      const recoveredHandoffs =
        droppedPrompt && input.loadDroppedInlineHandoffs !== undefined
          ? yield* input.loadDroppedInlineHandoffs()
          : undefined;
      const lostToolCalls = runtimeLost
        ? yield* loadLostRootToolCalls.pipe(
            Effect.catchCauseIf(
              (loadCause) => !Cause.hasInterruptsOnly(loadCause),
              (loadCause) =>
                Effect.logWarning(
                  "orchestration V2 failed to read tool calls lost with the provider runtime",
                  { runId: input.run.id, cause: loadCause },
                ).pipe(Effect.as([])),
            ),
          )
        : [];
      yield* persistRunFailure({
        run: input.run,
        rootNode: input.rootNode,
        checkpointScope: input.checkpointScope,
        providerThread,
        attempt: input.attempt,
        writeIfRunCurrent: {
          activeAttemptId: input.attempt.id,
          expectedStatus: "running",
        },
        openRunOwnedSubagents: openSubagents,
        ...(abandonedProviderTurn === null ? {} : { abandonedProviderTurn }),
        ...(recoveredHandoffs === undefined ? {} : { restoredHandoffs: recoveredHandoffs }),
        lostToolCalls,
        completedAt,
        terminal: {
          ...input.makeFailedTerminalEvent(
            makeProviderFailure({
              cause: squashed,
              message:
                knownProviderFailureMessage(squashed) ?? userFacingDatabaseErrorMessage(squashed),
              class: "unknown",
            }),
            latestItemOrdinal + 1,
          ),
          ...(droppedPrompt ? { promptDropped: true as const } : {}),
        },
        failureItemPersisted: false,
        refreshAfterTurn: input.refreshAfterTurn,
      });
    });

    return { finalizeRootRun, handleIngestionFailure };
  };

  return { persistRunFailure, makeRootRunSettlement };
}
