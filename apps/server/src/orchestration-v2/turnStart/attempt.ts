import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  RunId,
  RunAttemptId,
  NodeId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as EventSink from "../EventSink.ts";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProjectionStore from "../ProjectionStore.ts";
import {
  knownProviderFailureMessage,
  makeProviderFailure,
} from "@hobotnica/provider-core/server/failure";
import * as RunExecutionService from "../RunExecutionService.ts";

export class ProviderTurnStartError extends Schema.TaggedError<ProviderTurnStartError>()(
  "ProviderTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    attemptId: Schema.optional(RunAttemptId),
    rootNodeId: Schema.optional(NodeId),
  },
) {}
export const isProviderTurnStartError = Schema.is(ProviderTurnStartError);

export const startFailureMessage = (error: Error): string => {
  const nestedCause = "cause" in error ? error.cause : undefined;
  return (
    knownProviderFailureMessage(error) ??
    (nestedCause instanceof Error
      ? nestedCause.message
      : typeof nestedCause === "string"
        ? nestedCause
        : error.message)
  );
};

export type TurnStartProjection = Effect.Success<
  ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["getTurnStartContext"]>
>;

export const makeAttempt = ({
  eventSink,
  idAllocator,
  projectionStore,
}: {
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
}) => {
  // A cancelled restart stays "starting" until the previous turn confirms Stop. Neither
  // a racing start nor its failure can take ownership from the interrupt.
  const restartStopGuard = (attempt: OrchestrationV2RunAttempt) =>
    attempt.reason !== "steering_restart"
      ? {}
      : {
          unlessInterruptRequested: {
            requestId: idAllocator.derive.runSignalTurnItem({
              runId: attempt.runId,
              signal: "interrupt-request",
            }),
            resultId: idAllocator.derive.runSignalTurnItem({
              runId: attempt.runId,
              signal: "interrupt-result",
            }),
          },
        };

  /** The open work earlier runs left on this provider thread, from the few rows that can hold it. */
  const readInheritedBackgroundTurnItems = (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
    readonly runOrdinal: number;
  }) =>
    projectionStore
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        runStatuses: ["interrupted", "failed", "cancelled"],
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(
        Effect.map(({ runs, turnItems }) =>
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: input.threadId,
            currentProviderThreadId: input.providerThreadId,
            currentRunOrdinal: input.runOrdinal,
            runs,
            turnItems,
          }),
        ),
      );

  // Build draining callbacks outside startup scope so they cannot retain full thread history.
  const makeRunControls = (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: OrchestrationV2RunAttempt["id"];
    readonly rootNodeId: NodeId;
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
    readonly runOrdinal: number;
    readonly worktreePath: string | null;
    readonly inheritedBackgroundTurnItems: ReturnType<
      typeof RunExecutionService.selectInheritedBackgroundTurnItems
    >;
  }) => {
    const isCurrentAttemptIn = (statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
      projectionStore
        .getRun(input.threadId, input.runId)
        .pipe(
          Effect.map(
            (run) => run?.activeAttemptId === input.attemptId && statuses.includes(run.status),
          ),
        );
    const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
      isCurrentAttemptIn([expectedStatus]);
    return {
      isCurrentAttemptInStatus,
      loadInheritedBackgroundTurnItems: () =>
        readInheritedBackgroundTurnItems(input).pipe(
          Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems)),
        ),
      loadPendingBackgroundTasks: (
        fallback: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
      ) =>
        projectionStore
          // Without the filter this also reads the provider thread of every subagent the thread ever had.
          .getThreadRecords(input.threadId, ["providerThreads"], {
            providerThreadIds: [input.providerThreadId],
          })
          .pipe(
            Effect.map(
              ({ providerThreads }) =>
                providerThreads.find((stored) => stored.id === input.providerThreadId)
                  ?.pendingBackgroundTasks,
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to read stored background tasks before a turn start.", {
                threadId: input.threadId,
                cause,
              }).pipe(Effect.as(fallback)),
            ),
          ),
      shouldStartProviderTurn: () => isCurrentAttemptInStatus("running"),
      shouldFinalizeRun: () => isCurrentAttemptIn(["starting", "running"]),
      hasUnpairedRunInterruptRequest: () =>
        projectionStore
          .hasUnpairedRunInterruptRequest(
            input.threadId,
            idAllocator.derive.runSignalTurnItem({
              runId: input.runId,
              signal: "interrupt-request",
            }),
            idAllocator.derive.runSignalTurnItem({
              runId: input.runId,
              signal: "interrupt-result",
            }),
            // A late terminal must not answer a Stop addressed to a newer attempt of this run.
            input.rootNodeId,
          )
          .pipe(
            Effect.retry({ times: 2 }),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
      hasWorkspaceMoved: () =>
        projectionStore.getThreadRecords(input.threadId, []).pipe(
          Effect.map((current) => current.thread.worktreePath !== input.worktreePath),
          Effect.catchCause(() => Effect.succeed(false)),
        ),
      loadUnsettledWork: (threadId: ThreadId, nodeIds: ReadonlyArray<NodeId>) =>
        projectionStore
          .getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
            nodeIds,
            subagentIds: nodeIds,
            turnItemStatuses: ["pending", "running", "waiting"],
          })
          .pipe(
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () =>
                Effect.succeed({ subagents: [], nodes: [], turnItems: [] }),
            }),
          ),
      loadRunInterruptReason: () =>
        projectionStore
          .getThreadRecords(input.threadId, ["turnItems"], {
            turnItemTypes: ["run_interrupt_request"],
            turnItemRunIds: [input.runId],
          })
          .pipe(
            Effect.map(({ turnItems }) => {
              const request = turnItems.find((item) => item.type === "run_interrupt_request");
              return request?.type === "run_interrupt_request" ? request.message : undefined;
            }),
            Effect.retry({ times: 2 }),
            Effect.catchCause(() => Effect.undefined),
          ),
    };
  };

  const settleRunBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.settleBeforeStart")(
    function* (input: {
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly signal: string;
      readonly status: "completed" | "failed";
      readonly now: DateTime.Utc;
      readonly startedAt?: DateTime.Utc;
      readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
      readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
      readonly item:
        | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
        | Pick<
            Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
            "type" | "title" | "input" | "output" | "exitCode"
          >;
      readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
    }) {
      const { run, rootNode, attempt, turnItems, now, status } = input;
      const runId = run.id;
      const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
      const item: OrchestrationV2TurnItem = {
        id: idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
        threadId: run.threadId,
        runId,
        nodeId: rootNode.id,
        providerThreadId: input.itemProviderThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal:
          Math.max(
            0,
            ...turnItems.filter((item) => item.runId === runId).map((item) => item.ordinal),
          ) + 1,
        status,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...input.item,
      };
      const eventPayloads = [
        { type: "turn-item.updated", payload: item },
        { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
        {
          type: "run-attempt.updated",
          payload: { ...attempt, status, ...started, completedAt: now },
        },
        {
          type: "node.updated",
          payload: { ...rootNode, status, ...started, completedAt: now },
        },
        ...(input.providerThreadUpdate === undefined
          ? []
          : [
              {
                type: "provider-thread.updated" as const,
                payload: input.providerThreadUpdate,
              },
            ]),
      ] as const;
      const events = yield* Effect.forEach(eventPayloads, (event) =>
        Effect.gen(function* () {
          return {
            ...event,
            id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
            threadId: run.threadId,
            runId,
            nodeId: rootNode.id,
            providerInstanceId: input.providerInstanceId,
            occurredAt: now,
          } satisfies OrchestrationV2DomainEvent;
        }),
      );
      yield* eventSink.writeIfRunCurrent({
        threadId: run.threadId,
        runId,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        ...restartStopGuard(attempt),
        events,
      });
    },
  );

  const makeSettleStartFailure = ({
    run,
    rootNode,
    attempt,
    turnItems,
    providerThreadId,
  }: {
    readonly run: OrchestrationV2Run;
    readonly rootNode: OrchestrationV2ExecutionNode;
    readonly attempt: OrchestrationV2RunAttempt;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
  }) =>
    Effect.fn("ProviderTurnStartService.settleStartFailure")(function* (failed: {
      readonly signal: string;
      readonly title: string;
      readonly error: Error;
      readonly message?: string;
    }) {
      yield* settleRunBeforeStart({
        run,
        rootNode,
        attempt,
        turnItems,
        signal: failed.signal,
        status: "failed",
        now: yield* DateTime.now,
        providerInstanceId: run.providerInstanceId,
        itemProviderThreadId: providerThreadId,
        item: {
          type: "error",
          title: failed.title,
          failure: makeProviderFailure({
            cause: failed.error,
            message: failed.message ?? startFailureMessage(failed.error),
            class: "provider_error",
          }),
        },
      });
    });

  return {
    makeRunControls,
    readInheritedBackgroundTurnItems,
    settleRunBeforeStart,
    makeSettleStartFailure,
    restartStopGuard,
  };
};
