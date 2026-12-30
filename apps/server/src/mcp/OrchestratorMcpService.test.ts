import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpTaskBatchStatusResult,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/orchestrator/errors.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import {
  layerOrchestratorWithDefaultMocks,
  makeScope,
  makeThreadProjection,
  makeThreadRun,
  makeContextTransfer,
  type SubagentInput,
} from "./OrchestratorMcpService.testkit.ts";
import { taskFailureSourceRun } from "./orchestrator/taskResults.ts";

import {
  providerThreadFixture,
  turnItemFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";

const encodeBatch = Schema.encodeUnknownEffect(OrchestratorMcpTaskBatchStatusResult);

/** A batch row's full (`detail: true`) record; undefined for a compact row. */
const fullRow = (row: OrchestratorMcpTaskBatchStatusResult["tasks"][number] | undefined) =>
  row !== undefined && "childNodeId" in row ? row : undefined;

const codex = ProviderDriverKind.make("codex");

const cancelParentId = ThreadId.make("thread:cancel-queue-parent");
const cancelChildId = ThreadId.make("thread:cancel-queue-child");
const cancelTaskId = NodeId.make("task:cancel-queue");

/** Cancels a task whose child has `runs`, and reports which queued runs that cancelled, and where. */
const queuedCancelFixture = {
  taskId: cancelTaskId,
  laterTaskId: NodeId.make("task:cancel-queue-later"),
  cancelQueued: Effect.fnUntraced(function* (input: {
    readonly taskStatus: "running" | "completed";
    readonly runs: NonNullable<Parameters<typeof makeThreadProjection>[0]["runs"]>;
    /** The orchestrator found another task's turn last, so it leaves the child alone. */
    readonly superseded?: boolean;
  }) {
    const parent = makeThreadProjection({
      thread: { id: cancelParentId },
      subagents: [
        {
          id: cancelTaskId,
          status: input.taskStatus,
          childThreadId: cancelChildId,
          completionDelivery: { state: "pending" },
        },
      ],
    });
    const child = makeThreadProjection({
      thread: { id: cancelChildId },
      runs: input.runs,
      messages: input.runs.flatMap((run) =>
        run.id === undefined || run.id === "user"
          ? []
          : [
              {
                id: MessageId.make(`message:${run.id}`),
                text: run.id,
                senderThreadId: run.id === "other" ? ThreadId.make("thread:other") : cancelParentId,
              },
            ],
      ),
    });
    const underLock: string[] = [];
    const afterwards: string[] = [];
    const record =
      (into: string[]) => (command: { readonly type: string; readonly runId?: unknown }) =>
        Effect.sync(() => {
          if (command.type === "queued-run.cancel") into.push(String(command.runId));
          return { sequence: 1, storedEvents: [] };
        });
    const layer = layerOrchestratorWithDefaultMocks({
      getThreadRecords: (id) => Effect.succeed(id === cancelParentId ? parent : child),
      getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
      listAppOwnedChildThreadIds: () => Effect.succeed([]),
      getMessagesById: (_id, ids) =>
        Effect.succeed(
          new Map(
            child.messages
              .filter((message) => ids.includes(message.id))
              .map((message) => [message.id, message]),
          ),
        ),
      stopDelegatedTasks: () => Effect.void,
      cancelDelegatedTask: ({ stopDescendants }) =>
        input.superseded === true ? Effect.void : stopDescendants(record(underLock)),
      dispatch: record(afterwards),
    });
    const scope = makeScope({
      environmentId: EnvironmentId.make("test"),
      requestNamespace: "cancel",
      thread: {
        threadId: cancelParentId,
        providerSessionId: "cancel",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    });
    yield* OrchestratorMcpService.OrchestratorMcpService.use((service) =>
      service.cancelTask(scope, { taskId: cancelTaskId }),
    ).pipe(Effect.provide(layer));
    return { underLock, afterwards };
  }),
};

describe("OrchestratorMcpService", () => {
  it.effect.each(["individual", "group"] as const)(
    "handles terminal reads for %s wakes",
    (policy) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
        const childThreadId = ThreadId.make("thread:mcp-ack-child");
        const childRunId = RunId.make("run:mcp-ack-child");
        const taskId = NodeId.make("node:mcp-ack-task");
        const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
        const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
        const acknowledgementAttempts = yield* Ref.make(0);
        const parentProjection = makeThreadProjection({
          thread: { id: parentThreadId },
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              title: "Merge",
              driver: codex,
              model: "gpt-5.6-terra",
              status: "completed",
              result: "terminal result",
              structuredResult: { status: "accepted", sourceRunId: childRunId, value: null },
              completionDelivery: { state: "pending" },
              ...(policy === "group"
                ? { wakeGroup: "review", completionWake: "group_barrier" }
                : {}),
            },
          ],
        });
        const childProjection = makeThreadProjection({
          thread: { id: childThreadId, title: "Child" },
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: "completed",
              startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
              completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            },
            {
              id: RunId.make("run:mcp-ack-continuation"),
              ordinal: 2,
              status: "failed",
              outputSchema: { type: "object" },
              output: { value: { verdict: "block" }, submittedAt: "2026-10-03T10:04:00Z" },
              startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
              completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
            },
          ],
          contextTransfers: [
            makeContextTransfer({
              id: resultTransferId,
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { runId: childRunId },
            }),
          ],
          messages: [
            {
              id: MessageId.make("message:mcp-ack-result"),
              runId: childRunId,
              role: "assistant",
              text: "terminal result",
              createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
              updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            },
          ],
        });
        let hasNestedWork = true;
        let settleAfterTaskRead = false;
        const layerService = layerOrchestratorWithDefaultMocks({
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              if (threadId !== parentThreadId) {
                return hasNestedWork
                  ? {
                      ...childProjection,
                      contextTransfers: [],
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection;
              }
              const snapshot = hasNestedWork
                ? {
                    ...parentProjection,
                    subagents: parentProjection.subagents.map(
                      ({ structuredResult: _, ...task }) => ({
                        ...task,
                        result: null,
                        status: "running" as const,
                      }),
                    ),
                  }
                : parentProjection;
              if (settleAfterTaskRead) {
                settleAfterTaskRead = false;
                hasNestedWork = false;
              }
              return snapshot;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (commandIds) => [
              ...commandIds,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        });
        const scope = makeScope({
          environmentId: EnvironmentId.make("environment:mcp-ack"),
          requestNamespace: "provider-session:mcp-ack",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-ack",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const pending = yield* service.taskStatus(scope, { taskId });
          assert.equal(pending.status, "running");
          assert.equal(pending.workState, "waiting_for_children");
          assert.isNull(pending.summary);
          assert.isNull(pending.resultContextTransferId);
          assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
          hasNestedWork = false;
          const batch = yield* service.taskStatus(scope, { taskIds: [taskId] });
          assert.equal("tasks" in batch && batch.tasks[0]?.summary, "terminal result");
          assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
          // A batch row is compact by default and never acknowledges, `detail: true` included.
          const compact = "tasks" in batch ? batch.tasks[0] : undefined;
          assert.notProperty(batch, "next");
          assert.notProperty(compact ?? {}, "childRunId");
          assert.notProperty(compact ?? {}, "telemetry");
          assert.notProperty(compact ?? {}, "summaryTruncated");
          const detailed = yield* service.taskStatus(scope, { taskIds: [taskId], detail: true });
          const full = "tasks" in detailed ? detailed.tasks[0] : undefined;
          assert.property(full ?? {}, "childRunId");
          assert.property(full ?? {}, "providerInstanceId");
          assert.property(full ?? {}, "hasPendingChildRuns");
          assert.equal(compact?.link, full?.link);
          assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
          if (policy === "individual") {
            const error = yield* service.taskStatus(scope, { taskId }).pipe(Effect.flip);
            assert.equal(error.code, "orchestration_error");
          }

          // Completion lands after task selection, before the remaining parent/child reads.
          hasNestedWork = true;
          settleAfterTaskRead = true;
          const result = yield* service.taskStatus(scope, { taskId });
          assert.equal(result.status, "completed");
          assert.equal(result.summary, "terminal result");
          assert.equal(result.latestTerminalRunId, childRunId);
          assert.equal(result.latestTerminalStatus, "completed");
          assert.equal(result.resultContextTransferId, resultTransferId);
          const settled = yield* service.taskStatus(scope, { taskId });
          assert.deepEqual(settled.structuredResult, {
            status: "accepted",
            sourceRunId: childRunId,
            value: null,
          });
          const commandIds = yield* Ref.get(acknowledgementCommandIds);
          assert.lengthOf(commandIds, policy === "individual" ? 3 : 0);
          if (policy === "individual") assert.notEqual(commandIds[0], commandIds[1]);

          const missing = yield* service
            .taskStatus(scope, { taskId: NodeId.make("node:mcp-ack-missing") })
            .pipe(Effect.flip);
          assert.equal(missing.code, "task_not_found");
          assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
          assert.include(missing.message, `${taskId} (Merge)`);
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: codex,
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      });
      const childProjection = makeThreadProjection({
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: cutRunId,
            ordinal: 1,
            status: "cancelled",
            delegatedTaskId: taskId,
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
          { id: RunId.make("run:mcp-restart-later"), ordinal: 2, status: "running" },
        ],
      });
      let childRuns = childProjection.runs;
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(
            threadId === parentThreadId
              ? parentProjection
              : { ...childProjection, runs: childRuns },
          ),
        delegatedTaskResultPending: () =>
          readFails
            ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
            : Effect.succeed(awaitsRestart),
        dispatch: () => Ref.update(dispatched, (count) => count + 1).pipe(Effect.as({} as never)),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, { taskId }).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, { taskId });
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = makeThreadRun(childProjection.thread, {
          id: continuationRunId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          restartContinuationOfRunId: cutRunId,
        });
        childRuns = [...childProjection.runs, continuationRun];
        const continuing = yield* service.taskStatus(scope, { taskId });
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...childProjection.runs,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, { taskId });
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
        ];
        const unstarted = yield* service.taskStatus(scope, { taskId });
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, { taskId });
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect.each(["claimed", "marked"] as const)(
    "holds provisional timeout status with active grandchildren when the timeout is %s",
    (timeout) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-timeout-grandchild-parent");
        const childThreadId = ThreadId.make("thread:mcp-timeout-grandchild-child");
        const childRunId = RunId.make("run:mcp-timeout-grandchild-child");
        const taskId = NodeId.make("node:mcp-timeout-grandchild-task");
        const parentProjection = makeThreadProjection({
          thread: { id: parentThreadId },
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: codex,
              model: "gpt-5.6-terra",
              status: "running",
              ...(timeout === "marked"
                ? { cancelledRunId: childRunId, cancellationReason: "execution_timeout" }
                : {}),
              executionTimeoutMs: 1_000,
              result: null,
              completionDelivery: { state: "pending" },
            },
          ],
        });
        const childProjection = makeThreadProjection({
          thread: { id: childThreadId, title: "Child" },
          runs: [{ id: childRunId, ordinal: 1, status: "interrupted", delegatedTaskId: taskId }],
          subagents: [
            {
              id: NodeId.make("node:mcp-timeout-grandchild-leaf"),
              threadId: childThreadId,
              origin: "app_owned",
              status: "running",
              result: null,
              completionDelivery: { state: "pending" },
            },
          ],
        });
        const layerService = layerOrchestratorWithDefaultMocks({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          delegatedTaskResultPending: () => Effect.succeed(false),
          isTaskTimeoutClaimed: (id) => {
            assert.equal(id, taskId);
            assert.equal(timeout, "claimed");
            return Effect.succeed(true);
          },
        });
        const scope = makeScope({
          environmentId: EnvironmentId.make("environment:mcp-timeout-grandchild"),
          requestNamespace: "provider-session:mcp-timeout-grandchild",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-timeout-grandchild",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.taskStatus(scope, { taskId });
          assert.deepInclude(result, {
            taskId,
            childRunId,
            status: "running",
            workState: "working",
            summary: null,
            latestTerminalRunId: null,
            latestTerminalStatus: null,
            latestTerminalSummary: null,
            resultContextTransferId: null,
          });
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect("reports a child run the provider has not started yet as starting", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-starting-parent");
      const childThreadId = ThreadId.make("thread:mcp-starting-child");
      const childRunId = RunId.make("run:mcp-starting-child");
      const taskId = NodeId.make("node:mcp-starting-task");
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: codex,
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
          },
        ],
      });
      let providerStarted = false;
      const childProjection = () =>
        makeThreadProjection({
          thread: { id: childThreadId, title: "Child task" },
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: providerStarted ? "running" : "starting",
              startedAt: providerStarted ? DateTime.makeUnsafe("2026-10-24T10:00:00Z") : null,
              delegatedTaskId: taskId,
            },
          ],
          providerThreads: [
            providerThreadFixture({
              id: ProviderThreadId.make("provider-thread:mcp-starting-child"),
              driver: codex,
              providerInstanceId: ProviderInstanceId.make("codex"),
              appThreadId: childThreadId,
              status: "not_loaded",
              pendingBackgroundTasks: [],
              createdAt: DateTime.makeUnsafe("2026-10-24T10:00:00Z"),
            }),
          ],
        });
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-starting"),
        requestNamespace: "provider-session:mcp-starting",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-starting",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service.taskStatus(scope, { taskId });
        assert.equal(waiting.status, "starting");
        assert.equal(waiting.workState, "working");
        assert.equal(waiting.childRunId, childRunId);
        providerStarted = true;
        const started = yield* service.taskStatus(scope, { taskId });
        assert.equal(started.status, "running");
        assert.equal(started.workState, "working");
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [taskA, taskB].map((id) => ({
          id,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          driver: codex,
          model: "gpt-5.6-terra",
          status: "running",
          result: null,
        })),
      });
      const run = (ordinal: number, delegatedTaskId: NodeId) => ({
        id: RunId.make(`run:mcp-report-${ordinal}`),
        ordinal,
        status: "completed" as const,
        delegatedTaskId,
        startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
        completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
      });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The mock ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        makeThreadProjection({
          thread: { id: childThreadId, title: "Child task" },
          runs,
          messages: reports.map(([ordinal, text]) => ({
            id: MessageId.make(`message:mcp-report-${ordinal}`),
            runId: runs[ordinal - 1]!.id,
            role: "assistant",
            text,
            createdAt: runs[ordinal - 1]!.completedAt,
            updatedAt: runs[ordinal - 1]!.completedAt,
          })),
        });
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
        delegatedTaskResultPending: () => Effect.succeed(false),
        dispatch: () => Effect.succeed({} as never),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, { taskId: taskA });
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, { taskId: taskB })).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, { taskId: taskA });
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, { taskId: taskB })).summary, "REPORT-B");
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      let finished = false;
      let firstRun = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        makeThreadProjection({
          thread: { id: parentThreadId },
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: codex,
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending" },
            },
          ],
        });
      const childRun = () => ({
        id: RunId.make("run:mcp-next-child"),
        ordinal: 1,
        status: finished && !firstRun ? ("completed" as const) : ("running" as const),
        // A task's first run is untagged; the child's fork node names the task.
        ...(firstRun ? {} : { delegatedTaskId: taskId }),
      });
      const childProjection = () =>
        makeThreadProjection({
          thread: {
            id: childThreadId,
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  {
                    kind: "user_input",
                    status: "pending",
                    id: RuntimeRequestId.make("request:mcp-next-child"),
                    nodeId: taskId,
                    providerTurnId: null,
                    nativeRequestRef: null,
                    createdAt: DateTime.makeUnsafe("2026-10-24T10:00:00Z"),
                    resolvedAt: null,
                    responseCapability:
                      pendingRequest === "live"
                        ? {
                            type: "live",
                            providerSessionId: ProviderSessionId.make("mcp-next-child"),
                          }
                        : { type: "message" },
                  },
                ],
        });
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId, fields, filter) => {
          if (
            threadId === childThreadId &&
            fields.length === 1 &&
            fields[0] === "runtimeRequests"
          ) {
            assert.deepEqual(filter?.runtimeRequestStatuses, ["pending"]);
          }
          return Effect.succeed(
            threadId === parentThreadId ? parentProjection() : childProjection(),
          );
        },
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        getProjectThreadRecords: () => Effect.succeed(childProjection()),
        waitForThread: () =>
          Effect.succeed({
            threadId: childThreadId,
            run: childProjection().runs[0]!,
            timedOut: !finished || firstRun,
          }),
        dispatch: () => Effect.succeed({} as never),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, { taskId });
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        // A running batch row carries no `next`; the envelope states it once.
        const batch = yield* service.taskStatus(scope, { taskIds: [taskId] });
        assert.equal("next" in batch && batch.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        assert.notProperty("tasks" in batch ? batch.tasks[0] : {}, "next");
        const detailed = yield* service.taskStatus(scope, { taskIds: [taskId], detail: true });
        assert.notProperty(detailed, "next");
        assert.equal(
          fullRow("tasks" in detailed ? detailed.tasks[0] : undefined)?.next,
          ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        );
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = "live";
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");

        // A question answered by message does not stop the child.
        pendingRequest = "message";
        const working = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(working.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        pendingRequest = null;

        firstRun = true;
        const first = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(first.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // An untagged run after the task has its result is no longer that task.
        finished = true;
        const followUp = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(followUp.timedOut);
        assert.notProperty(followUp, "next");
        firstRun = false;

        const completed = yield* service.taskStatus(scope, { taskId });
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const settledBatch = yield* service.taskStatus(scope, { taskIds: [taskId] });
        assert.notProperty(settledBatch, "next");
        assert.equal("tasks" in settledBatch && settledBatch.tasks[0]?.summary, "done");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect("does not dispose delivery when a nonterminal task has no active child run", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-child");
      const taskId = NodeId.make("node:mcp-cancel-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: codex,
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      });
      const childProjection = makeThreadProjection({
        thread: { id: childThreadId, title: "Child" },
      });
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        listAppOwnedChildThreadIds: () => Effect.succeed([]),
        dispatch: (command) =>
          Ref.update(dispatched, (commands) => [...commands, command]).pipe(Effect.as({} as never)),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-cancel"),
        requestNamespace: "provider-session:mcp-cancel",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-unstarted-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make<"running" | "cancelled">("running");
        const parentProjection = (taskStatus: "running" | "cancelled") =>
          makeThreadProjection({
            thread: { id: parentThreadId },
            subagents: [
              {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                origin: "app_owned",
                childThreadId,
                driver: codex,
                model: "gpt-5.6-terra",
                status: taskStatus,
                result: null,
                completionDelivery: { state: "pending" },
              },
            ],
          });
        // A finished run whose binding to the follow-up was lost.
        const childProjection = makeThreadProjection({
          thread: { id: childThreadId, title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [{ id: RunId.make("run:mcp-orphan-child"), ordinal: 1, status: "completed" }],
        });
        const layerService = layerOrchestratorWithDefaultMocks({
          getThreadRecords: (threadId) =>
            threadId === parentThreadId
              ? Effect.map(Ref.get(status), parentProjection)
              : Effect.succeed(childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          delegatedTaskResultPending: () => Effect.succeed(false),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command }) =>
            Ref.update(dispatched, (commands) => [...commands, command]),
          // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "subagent.stop" ? Ref.set(status, "cancelled") : Effect.void,
              ),
              Effect.as({} as never),
            ),
        });
        const scope = makeScope({
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect("does not dispose delivery when the child stop fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: codex,
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      });
      const childProjection = makeThreadProjection({
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
      });
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        listAppOwnedChildThreadIds: () => Effect.succeed([]),
        dispatch: (command) =>
          Ref.update(dispatched, (commands) => [...commands, command]).pipe(
            Effect.andThen(Effect.fail(new Error("simulated stop failure") as never)),
          ),
        stopDelegatedTasks: () => Effect.void,
        cancelDelegatedTask: ({ command, stopDescendants }) =>
          stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
            Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            Effect.andThen(
              Effect.fail(
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: new Error("simulated stop failure"),
                }) as never,
              ),
            ),
          ),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-cancel-failed"),
        requestNamespace: "provider-session:mcp-cancel-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-failed-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.equal(
          error.message,
          `Unable to stop delegated task ${taskId}: simulated stop failure`,
        );
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop"],
        );
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect(
    "cancels a timeout-marked bound task whose child run already ended instead of rejecting as not cancellable",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-cancel-held-timeout-parent");
        const childThreadId = ThreadId.make("thread:mcp-cancel-held-timeout-child");
        const childRunId = RunId.make("run:mcp-cancel-held-timeout-child");
        const taskId = NodeId.make("node:mcp-cancel-held-timeout-task");
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const parentProjection = makeThreadProjection({
          thread: { id: parentThreadId },
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: codex,
              model: "gpt-5.6-terra",
              status: "running",
              cancelledRunId: childRunId,
              cancellationReason: "execution_timeout",
              executionTimeoutMs: 1_000,
              result: null,
              completionDelivery: { state: "pending" },
            },
          ],
        });
        const childProjection = makeThreadProjection({
          thread: { id: childThreadId, title: "Child" },
          runs: [{ id: childRunId, ordinal: 1, status: "interrupted", delegatedTaskId: taskId }],
        });
        const layerService = layerOrchestratorWithDefaultMocks({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          delegatedTaskResultPending: () => Effect.succeed(false),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command }) =>
            Ref.update(dispatched, (commands) => [...commands, command]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
        });
        const scope = makeScope({
          environmentId: EnvironmentId.make("environment:mcp-cancel-held-timeout"),
          requestNamespace: "provider-session:mcp-cancel-held-timeout",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-cancel-held-timeout",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-held-timeout-task",
          });
          assert.deepEqual(result, { taskId, status: "cancel_requested" });
          assert.deepEqual(
            (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
            ["thread.stop", "delegated_task.completion-delivery.dispose"],
          );
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect(
    "task_cancel removes the parent's held and queued follow-ups and leaves other queued work intact",
    () =>
      Effect.gen(function* () {
        const { taskId, laterTaskId, cancelQueued } = queuedCancelFixture;
        const queued = [
          { id: RunId.make("follow-up"), ordinal: 2, status: "queued" as const },
          { id: RunId.make("held"), ordinal: 3, status: "queued" as const, queueHeld: true },
          { id: RunId.make("user"), ordinal: 4, status: "queued" as const },
          { id: RunId.make("other"), ordinal: 5, status: "queued" as const },
          // The same parent sent these, as a task of its own and as a follow-up to that task.
          {
            id: RunId.make("later-task"),
            ordinal: 6,
            status: "queued" as const,
            delegatedTaskId: laterTaskId,
          },
          { id: RunId.make("later-follow-up"), ordinal: 7, status: "queued" as const },
        ];
        for (const status of ["running", "completed"] as const) {
          const cancelled = yield* cancelQueued({
            taskStatus: status,
            runs: [
              { id: RunId.make("own"), ordinal: 1, status, delegatedTaskId: taskId },
              ...queued,
            ],
          });
          assert.deepEqual(cancelled, { underLock: ["follow-up", "held"], afterwards: [] });
        }
      }),
  );

  it.effect("task_cancel leaves the queue of a child that moved on to another task", () =>
    Effect.gen(function* () {
      const { taskId, laterTaskId, cancelQueued } = queuedCancelFixture;
      const cancelled = yield* cancelQueued({
        taskStatus: "completed",
        superseded: true,
        runs: [
          { id: RunId.make("own"), ordinal: 1, status: "completed", delegatedTaskId: taskId },
          { id: RunId.make("follow-up"), ordinal: 2, status: "queued" },
          {
            id: RunId.make("later-task"),
            ordinal: 3,
            status: "running",
            delegatedTaskId: laterTaskId,
          },
        ],
      });
      assert.deepEqual(cancelled, { underLock: [], afterwards: [] });
    }),
  );

  it.effect("task_cancel cancels a follow-up task that waits behind another task's turn", () =>
    Effect.gen(function* () {
      const { taskId, laterTaskId, cancelQueued } = queuedCancelFixture;
      const cancelled = yield* cancelQueued({
        taskStatus: "running",
        // The turn that ran last is the other task's.
        superseded: true,
        runs: [
          {
            id: RunId.make("current"),
            ordinal: 1,
            status: "running",
            delegatedTaskId: laterTaskId,
          },
          { id: RunId.make("follow-up"), ordinal: 2, status: "queued" },
          { id: RunId.make("own"), ordinal: 3, status: "queued", delegatedTaskId: taskId },
        ],
      });
      assert.deepEqual(cancelled, { underLock: [], afterwards: ["own"] });
    }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: codex,
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      });
      const childProjection = makeThreadProjection({
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
      });
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        listAppOwnedChildThreadIds: () => Effect.succeed([]),
        dispatch: (command) =>
          Ref.update(dispatched, (commands) => [...commands, command]).pipe(
            Effect.andThen(
              command.type === "delegated_task.completion-delivery.dispose"
                ? Effect.fail(new Error("simulated disposal failure") as never)
                : Effect.succeed({} as never),
            ),
          ),
        stopDelegatedTasks: () => Effect.void,
        cancelDelegatedTask: ({ command, stopDescendants }) =>
          stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
            Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
          ),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect(
    "reports the dispatch cause instead of the generic wrapper when disposing a finished task's completion delivery fails",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-parent");
        const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-child");
        const taskId = NodeId.make("node:mcp-cancel-dispose-cause-task");
        const parentProjection = makeThreadProjection({
          thread: { id: parentThreadId },
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: codex,
              model: "gpt-5.6-terra",
              status: "completed",
              result: "Done.",
              completionDelivery: { state: "pending" },
            },
          ],
        });
        const childProjection = makeThreadProjection({
          thread: { id: childThreadId, title: "Child" },
        });
        const layerService = layerOrchestratorWithDefaultMocks({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: () => Effect.void,
          dispatch: (command) =>
            command.type === "delegated_task.completion-delivery.dispose"
              ? Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: new Error("refused by the orchestrator"),
                  }) as never,
                )
              : Effect.succeed({} as never),
        });
        const scope = makeScope({
          environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-cause"),
          requestNamespace: "provider-session:mcp-cancel-dispose-cause",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-cancel-dispose-cause",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        });
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .cancelTask(scope, { taskId, clientRequestId: "cancel-dispose-dispatch-cause" })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerService));
        assert.equal(error.code, "orchestration_error");
        assert.equal(
          error.message,
          `Unable to dispose delegated task ${taskId} completion delivery: refused by the orchestrator`,
        );
      }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId, runtimeMode: "approval-required", interactionMode: "plan" },
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: codex,
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      });
      const childProjection = makeThreadProjection({
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
      });
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        listAppOwnedChildThreadIds: () => Effect.succeed([]),
        dispatch: (command) =>
          Ref.update(dispatched, (commands) => [...commands, command]).pipe(
            Effect.andThen(
              command.type === "delegated_task.completion-delivery.dispose"
                ? Effect.fail(new Error("simulated disposal failure") as never)
                : Effect.succeed({} as never),
            ),
          ),
        stopDelegatedTasks: () => Effect.void,
        cancelDelegatedTask: ({ command, stopDescendants }) =>
          stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
            Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
          ),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerService));
    }),
  );

  const cancelOverRaisedGrandchild = (child: {
    readonly deleted: boolean;
    readonly raisedDuringStop?: boolean;
  }) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ): SubagentInput => ({
        id: NodeId.make(id),
        threadId,
        origin: "app_owned",
        childThreadId: childId,
        driver: codex,
        model: "gpt-5.6-terra",
        status: settled === undefined ? "running" : "completed",
        result: settled === undefined ? null : "Done.",
        completionDelivery: { state: settled === undefined ? "pending" : "delivered" },
      });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [
          parentThreadId,
          makeThreadProjection({
            thread: {
              id: parentThreadId,
              runtimeMode: "approval-required",
              interactionMode: "default",
            },
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          }),
        ],
        [
          childThreadId,
          makeThreadProjection({
            thread: { id: childThreadId, title: "Child" },
            runs: [{ id: RunId.make("run:mcp-cancel-grandchild-child"), status: "running" }],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
          }),
        ],
        [
          settledThreadId,
          makeThreadProjection({
            thread: { id: settledThreadId },
          }),
        ],
        [
          grandchildThreadId,
          makeThreadProjection({
            thread: { id: grandchildThreadId },
          }),
        ],
      ]);
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId, fields, filter) =>
          ((fields as ReadonlyArray<string>).includes("subagents")
            ? Ref.update(subagentReads, (reads) => [...reads, filter])
            : Effect.void
          ).pipe(Effect.as(projections.get(threadId)!)),
        listAppOwnedChildThreadIds: (threadId) =>
          Effect.succeed(
            projections
              .get(threadId)!
              .subagents.flatMap((task) =>
                task.origin === "app_owned" && task.childThreadId !== null
                  ? [task.childThreadId]
                  : [],
              ),
          ),
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === grandchildThreadId && child.raisedDuringStop !== true
              ? liveThreadShell(threadId)
              : threadId === childThreadId && child.deleted
                ? null
                : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
          ),
        dispatch: (command) =>
          Ref.update(dispatched, (commands) => [...commands, command]).pipe(Effect.as({} as never)),
        cancelDelegatedTask: ({ command, stopDescendants }) =>
          stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
            Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
          ),
        stopDelegatedTasks: () =>
          Effect.gen(function* () {
            const limit = yield* DispatchModeLimit;
            if (child.raisedDuringStop === true && limit?.refused !== undefined) {
              const refusal: DispatchModeRefusal = {
                threadId: grandchildThreadId,
                mode: "runtime",
                runtimeMode: "full-access",
                interactionMode: "default",
              };
              yield* Ref.set(limit.refused, refusal);
              return yield* new OrchestratorThreadAboveModeLimitError({
                commandId: CommandId.make("stop-grandchild"),
                threadId: grandchildThreadId,
                mode: "runtime",
                runtimeMode: "full-access",
                interactionMode: "default",
              });
            }
            yield* Ref.set(stoppedBelow, true);
          }),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
          .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(Effect.provide(layerService));
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: false }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("reports a task under the child that its user raises while it is being stopped", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({ deleted: false, raisedDuringStop: true });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
    }),
  );

  it.effect("checks the tasks under a deleted child before cancelling it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: true }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  const failedTask = (
    parentThreadId: ThreadId,
    childThreadId: ThreadId,
    id: NodeId,
  ): SubagentInput => ({
    id,
    threadId: parentThreadId,
    origin: "app_owned",
    childThreadId,
    driver: codex,
    model: "gpt-5.6-terra",
    status: "failed",
    result: "The agent stopped.",
    completionDelivery: { state: "acknowledged" },
  });

  const rootError = (
    childThreadId: ThreadId,
    run: { readonly id: RunId; readonly rootNodeId: NodeId },
    failure: OrchestrationV2ProviderFailure,
    at: DateTime.Utc,
  ) =>
    turnItemFixture({
      id: TurnItemId.make(`item:${run.id}:error`),
      threadId: childThreadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      ordinal: 1,
      status: "failed",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "error",
      failure,
    });

  it.effect("reports a failure only for the task that owns its result transfer", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-failure-orphan-parent");
      const childThreadId = ThreadId.make("thread:mcp-failure-orphan-child");
      const originalTaskId = NodeId.make("node:mcp-failure-orphan-original");
      const followupTaskId = NodeId.make("node:mcp-failure-orphan-followup");
      const spawnRun = {
        id: RunId.make("run:mcp-failure-orphan-spawn"),
        rootNodeId: NodeId.make("node:mcp-failure-orphan-spawn-root"),
      };
      const at = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [
          failedTask(parentThreadId, childThreadId, originalTaskId),
          failedTask(parentThreadId, childThreadId, followupTaskId),
        ],
      });
      // The follow-up's own run is missing; only the original's untagged spawn run survives.
      const childProjection = makeThreadProjection({
        thread: {
          id: childThreadId,
          title: "Child",
          forkedFrom: { type: "node", nodeId: originalTaskId },
        },
        runs: [{ ...spawnRun, ordinal: 1, status: "failed", startedAt: at, completedAt: at }],
        turnItems: [
          rootError(
            childThreadId,
            spawnRun,
            {
              class: "usage_limit",
              code: "1308",
              message: "Plan limit reached.",
              retryable: false,
              resetAt,
            },
            at,
          ),
        ],
        contextTransfers: [
          makeContextTransfer({
            id: ContextTransferId.make("transfer:mcp-failure-orphan-original"),
            type: "subagent_result",
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { runId: spawnRun.id },
          }),
          // Names a run the child projection no longer holds.
          makeContextTransfer({
            id: ContextTransferId.make("transfer:mcp-failure-orphan-followup"),
            type: "subagent_result",
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { runId: RunId.make("run:mcp-failure-orphan-followup") },
          }),
        ],
      });
      // Ownership comes first: a follow-up with no run of its own has no source.
      const [original, followup] = parentProjection.subagents;
      assert.isUndefined(taskFailureSourceRun(parentThreadId, childProjection, followup!));
      assert.equal(
        taskFailureSourceRun(parentThreadId, childProjection, original!)?.id,
        spawnRun.id,
      );
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-failure-orphan"),
        requestNamespace: "provider-session:mcp-failure-orphan",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-failure-orphan",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // The orphaned follow-up never takes the original's failure.
        const followup = yield* service.taskStatus(scope, { taskId: followupTaskId });
        assert.equal(followup.status, "failed");
        assert.notProperty(followup, "failure");
        assert.notProperty(followup, "usageLimit");
        const original = yield* service.taskStatus(scope, { taskId: originalTaskId });
        assert.equal(original.status, "failed");
        assert.deepEqual(original.failure, {
          class: "usage_limit",
          code: "1308",
          retryable: false,
        });
        assert.deepEqual(original.usageLimit, { limitedUntil: resetAt });
        // Compact batch rows keep both through the result union's encoding.
        const [originalRow, followupRow] = (yield* encodeBatch(
          yield* service.taskStatus(scope, { taskIds: [originalTaskId, followupTaskId] }),
        ).pipe(Effect.orDie)).tasks;
        assert.equal(originalRow!.taskId, originalTaskId);
        assert.deepEqual(originalRow!.failure, original.failure);
        assert.deepEqual(originalRow!.usageLimit, original.usageLimit);
        assert.notProperty(originalRow!, "latestTerminalStatus");
        assert.equal(followupRow!.taskId, followupTaskId);
        assert.notProperty(followupRow!, "failure");
        assert.notProperty(followupRow!, "usageLimit");
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect("reads a follow-up's failure from its own wake run and keeps the original's own", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-failure-wake-parent");
      const childThreadId = ThreadId.make("thread:mcp-failure-wake-child");
      const originalTaskId = NodeId.make("node:mcp-failure-wake-original");
      const followupTaskId = NodeId.make("node:mcp-failure-wake-followup");
      const grandchildTaskId = NodeId.make("node:mcp-failure-wake-grandchild");
      const spawnRun = {
        id: RunId.make("run:mcp-failure-wake-spawn"),
        rootNodeId: NodeId.make("node:mcp-failure-wake-spawn-root"),
      };
      const followupRun = {
        id: RunId.make("run:mcp-failure-wake-followup"),
        rootNodeId: NodeId.make("node:mcp-failure-wake-followup-root"),
      };
      // The completion wake of the child's own subagent: untagged, and linked to the follow-up.
      const wakeRun = {
        id: RunId.make("run:mcp-failure-wake-wake"),
        rootNodeId: NodeId.make("node:mcp-failure-wake-wake-root"),
      };
      const at = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      const parentProjection = makeThreadProjection({
        thread: { id: parentThreadId },
        subagents: [
          failedTask(parentThreadId, childThreadId, originalTaskId),
          failedTask(parentThreadId, childThreadId, followupTaskId),
        ],
      });
      const childProjection = makeThreadProjection({
        thread: {
          id: childThreadId,
          title: "Child",
          forkedFrom: { type: "node", nodeId: originalTaskId },
        },
        runs: [
          { ...spawnRun, ordinal: 1, status: "failed", startedAt: at, completedAt: at },
          {
            ...followupRun,
            ordinal: 2,
            status: "completed",
            delegatedTaskId: followupTaskId,
            startedAt: at,
            completedAt: at,
          },
          { ...wakeRun, ordinal: 3, status: "failed", startedAt: at, completedAt: at },
        ],
        turnItems: [
          rootError(
            childThreadId,
            spawnRun,
            {
              class: "transport_error",
              code: "connection_lost",
              message: "Connection lost. Send a message to continue.",
              retryable: true,
            },
            at,
          ),
          rootError(
            childThreadId,
            wakeRun,
            {
              class: "usage_limit",
              code: "1308",
              message: "Plan limit reached.",
              retryable: false,
              resetAt,
            },
            at,
          ),
        ],
        messages: [
          {
            id: MessageId.make("message:mcp-failure-wake"),
            runId: wakeRun.id,
            text: "Delegated task finished.",
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: followupRun.id,
              generation: 1,
              taskIds: [grandchildTaskId],
            },
            createdAt: at,
          },
        ],
        contextTransfers: [
          // The finalizer records the wake run that produced the follow-up's result. It is listed
          // first so the original only reads its own transfer if the wake is kept out of its runs.
          makeContextTransfer({
            id: ContextTransferId.make("transfer:mcp-failure-wake-followup"),
            type: "subagent_result",
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { runId: wakeRun.id },
          }),
          makeContextTransfer({
            id: ContextTransferId.make("transfer:mcp-failure-wake-original"),
            type: "subagent_result",
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { runId: spawnRun.id },
          }),
        ],
      });
      // Each task reads its own transfer: the wake run is the follow-up's, never the original's.
      const [original, followup] = parentProjection.subagents;
      assert.equal(
        taskFailureSourceRun(parentThreadId, childProjection, original!)?.id,
        spawnRun.id,
      );
      assert.equal(
        taskFailureSourceRun(parentThreadId, childProjection, followup!)?.id,
        wakeRun.id,
      );
      const layerService = layerOrchestratorWithDefaultMocks({
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
      });
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-failure-wake"),
        requestNamespace: "provider-session:mcp-failure-wake",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-failure-wake",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const original = yield* service.taskStatus(scope, { taskId: originalTaskId });
        assert.equal(original.status, "failed");
        assert.deepEqual(original.failure, {
          class: "transport_error",
          code: "connection_lost",
          retryable: true,
        });
        assert.notProperty(original, "usageLimit");
        const followup = yield* service.taskStatus(scope, { taskId: followupTaskId });
        assert.equal(followup.status, "failed");
        assert.deepEqual(followup.failure, {
          class: "usage_limit",
          code: "1308",
          retryable: false,
        });
        assert.deepEqual(followup.usageLimit, { limitedUntil: resetAt });
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect(
    "keeps a resumed terminal status, a pause handle and a pending approval in compact rows",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-compact-parent");
        const resumedId = NodeId.make("node:mcp-compact-resumed");
        const pausedId = NodeId.make("node:mcp-compact-paused");
        const uncutId = NodeId.make("node:mcp-compact-uncut");
        const resumedChild = ThreadId.make("thread:mcp-compact-resumed-child");
        const pausedChild = ThreadId.make("thread:mcp-compact-paused-child");
        const uncutChild = ThreadId.make("thread:mcp-compact-uncut-child");
        const firstRun = RunId.make("run:mcp-compact-first");
        const laterRun = RunId.make("run:mcp-compact-later");
        const cutRun = RunId.make("run:mcp-compact-cut");
        const approvalRun = RunId.make("run:mcp-compact-approval");
        const uncutRun = RunId.make("run:mcp-compact-uncut");
        const childRoot = NodeId.make("node:mcp-compact-child-root");
        const approvalRoot = NodeId.make("node:mcp-compact-approval-root");
        const uncutRoot = NodeId.make("node:mcp-compact-uncut-root");
        const at = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
        const rootTurn = (nodeId: NodeId, runId: RunId) => ({
          id: nodeId,
          threadId: pausedChild,
          runId,
          rootNodeId: nodeId,
          parentNodeId: null,
          kind: "root_turn" as const,
          status: "running" as const,
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: null,
          completedAt: null,
        });
        const pausedTask = (
          id: NodeId,
          childThreadId: ThreadId,
          partialSummary: string | null,
        ) => ({
          id,
          threadId: parentThreadId,
          origin: "app_owned" as const,
          childThreadId,
          driver: codex,
          model: "gpt-5.6-terra",
          status: "waiting" as const,
          result: null,
          workState: "paused" as const,
          completedAt: null,
          pause: {
            sourceRunId: cutRun,
            reason: "turn_limit" as const,
            partialSummary,
            requiredNativeSessionId: "native-session:mcp-compact",
            canContinueInSession: true,
            remainingContinuations: 3,
          },
          completionDelivery: { state: "pending" as const },
        });
        const cutRunFixture = (rootNodeId: NodeId) => ({
          id: cutRun,
          ordinal: 1,
          status: "failed" as const,
          rootNodeId,
          startedAt: at,
          completedAt: at,
        });
        const parentProjection = makeThreadProjection({
          thread: { id: parentThreadId },
          subagents: [
            {
              id: resumedId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId: resumedChild,
              driver: codex,
              model: "gpt-5.6-terra",
              status: "running",
              result: null,
              completionDelivery: { state: "pending" },
            },
            pausedTask(pausedId, pausedChild, "Partial report"),
            pausedTask(uncutId, uncutChild, null),
          ],
        });
        const resumedProjection = makeThreadProjection({
          thread: {
            id: resumedChild,
            title: "Resumed",
            forkedFrom: { type: "node", nodeId: resumedId },
          },
          runs: [
            {
              id: firstRun,
              ordinal: 1,
              status: "completed",
              delegatedTaskId: resumedId,
              startedAt: at,
              completedAt: at,
            },
            {
              id: laterRun,
              ordinal: 2,
              status: "running",
              delegatedTaskId: resumedId,
              startedAt: at,
            },
          ],
        });
        const pausedProjection = makeThreadProjection({
          thread: { id: pausedChild, title: "Paused" },
          runs: [
            cutRunFixture(childRoot),
            {
              id: approvalRun,
              ordinal: 2,
              status: "running",
              rootNodeId: approvalRoot,
              delegatedTaskId: pausedId,
              startedAt: at,
            },
          ],
          nodes: [rootTurn(childRoot, cutRun), rootTurn(approvalRoot, approvalRun)],
          runtimeRequests: [
            {
              id: RuntimeRequestId.make("request:mcp-compact-approval"),
              nodeId: approvalRoot,
              kind: "command",
              status: "pending",
              providerTurnId: null,
              nativeRequestRef: null,
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("mcp-compact-paused"),
              },
              resolvedAt: null,
              createdAt: at,
            },
          ],
        });
        const uncutProjection = makeThreadProjection({
          thread: { id: uncutChild, title: "Uncut" },
          runs: [{ ...cutRunFixture(uncutRoot), id: uncutRun }],
          nodes: [{ ...rootTurn(uncutRoot, uncutRun), threadId: uncutChild }],
        });
        const layerService = layerOrchestratorWithDefaultMocks({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection
                : threadId === resumedChild
                  ? resumedProjection
                  : threadId === pausedChild
                    ? pausedProjection
                    : uncutProjection,
            ),
          dispatch: () => Effect.die("a batch read never acknowledges"),
        });
        const scope = makeScope({
          environmentId: EnvironmentId.make("environment:mcp-compact"),
          requestNamespace: "provider-session:mcp-compact",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-compact",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const encoded = yield* encodeBatch(
            yield* service.taskStatus(scope, { taskIds: [resumedId, pausedId, uncutId] }),
          ).pipe(Effect.orDie);
          const [resumed, paused, uncut] = [
            encoded.tasks[0]!,
            encoded.tasks[1]!,
            encoded.tasks[2]!,
          ];
          // A relaunched task keeps the outcome of the run that ended before its current one.
          assert.equal(resumed.status, "running");
          assert.equal(resumed.latestTerminalStatus, "completed");
          // The pause keeps only its resume handle; a dropped partial summary flags the row.
          assert.equal(paused.status, "paused");
          assert.deepEqual(paused.pause, {
            sourceRunId: cutRun,
            reason: "turn_limit",
            canContinueInSession: true,
            remainingContinuations: 3,
          });
          assert.equal(paused.summary, "Partial report");
          assert.isTrue(paused.summaryTruncated);
          assert.deepEqual(paused.pendingApproval, {
            requestId: "request:mcp-compact-approval",
            kind: "command",
            runId: approvalRun,
          });
          assert.deepEqual(uncut.pause, paused.pause);
          assert.isNull(uncut.summary);
          assert.notProperty(uncut, "summaryTruncated");
          assert.notProperty(uncut, "pendingApproval");
          // A full read names the resume handoff.
          const detailed = yield* service.taskStatus(scope, { taskIds: [pausedId], detail: true });
          assert.equal(
            "tasks" in detailed && "next" in detailed.tasks[0]!
              ? detailed.tasks[0].next
              : undefined,
            `Paused. Continue with task_resume({ taskId, expectedSourceRunId: "${cutRun}", clientRequestId }).`,
          );
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect("refuses seatIndex without waveId and with cursor", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-seat-guard");
      const layerService = layerOrchestratorWithDefaultMocks({});
      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-seat-guard"),
        requestNamespace: "provider-session:mcp-seat-guard",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-seat-guard",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const input of [
          { seatIndex: 0, waveId: "wave", cursor: "0.abcdef12" },
          { seatIndex: 0 },
        ]) {
          const error = yield* service.taskStatus(scope, input).pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.equal(error.message, "Pass seatIndex only with waveId, and not with cursor.");
        }
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect("refuses task_resume without orchestration capability before dispatching", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-resume-cap");
      const dispatched: Array<unknown> = [];
      const layerService = layerOrchestratorWithDefaultMocks({
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: 1, storedEvents: [] };
          }) as never,
      });
      const previewOnlyScope = makeScope({
        environmentId: EnvironmentId.make("environment:mcp-resume-cap"),
        requestNamespace: "provider-session:mcp-resume-cap",
        capabilities: new Set(["preview"]),
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-resume-cap",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .resumeTask(previewOnlyScope, {
            taskId: NodeId.make("task:1"),
            expectedSourceRunId: RunId.make("run:1"),
            clientRequestId: "resume-no-cap",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
        assert.deepEqual(dispatched, []);
      }).pipe(Effect.provide(layerService));
    }),
  );
});
