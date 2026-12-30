import { assert, it } from "@effect/vitest";
import {
  EventId,
  CommandId,
  MessageId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2TurnItem,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { threadShellFromProjection } from "./testkit/threadShellOracle.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import {
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  layerTest,
  modelSelection,
  driver,
  providerInstanceId,
  encodeUnknownJsonString,
  traceSqlStatements,
  assertShellIndexCoversShells,
  addRolledBackRecoveryCandidate,
  addOrphanedRecoveryCandidate,
} from "./ProjectionStore.testkit.ts";

it.effect("inherits the recorded checkpoint fork membership when run 3 executes before run 2", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("execution-order");
    const source = yield* store.getThreadProjection(threadId);
    const now = source.thread.createdAt;
    const runs = [3, 2].map((ordinal, executionIndex) => ({
      ...source.runs[0]!,
      id: RunId.make(`run:execution-order:${ordinal}`),
      userMessageId: MessageId.make(`message:execution-order:${ordinal}`),
      ordinal,
      status: "completed" as const,
      completedAt: DateTime.add(now, { seconds: executionIndex + 1 }),
    }));
    for (const [index, run] of runs.entries()) {
      yield* store.apply({
        id: EventId.make(`event:${run.id}`),
        type: "run.created",
        threadId,
        occurredAt: run.completedAt,
        payload: run,
      });
      yield* store.apply({
        id: EventId.make(`event:${run.id}:item`),
        type: "turn-item.updated",
        threadId,
        occurredAt: run.completedAt,
        payload: {
          ...source.turnItems[0]!,
          id: TurnItemId.make(`item:${run.id}`),
          runId: run.id,
          ordinal: index + 2,
          status: "completed",
          completedAt: run.completedAt,
        },
      });
    }
    const sourceHistory = yield* store.getThreadRecords(threadId, ["runs", "attempts"]);
    for (const [index, run] of runs.entries()) {
      const forkId = ThreadId.make(`fork:${run.id}`);
      const runIds = runs.slice(0, index + 1).map(({ id }) => id);
      const fork = {
        ...source.thread,
        id: forkId,
        lineage: {
          parentThreadId: threadId,
          relationshipToParent: "fork" as const,
          rootThreadId: threadId,
        },
        forkedFrom: { type: "run" as const, threadId, runId: run.id },
      };
      yield* events.append({
        events: [
          testEvents.threadCreated({
            id: `event:${forkId}`,
            threadId: forkId,
            occurredAt: now,
            forkSourceRunIds: runIds,
            payload: fork,
          }),
        ],
      });
      const [recorded] = yield* events.read({ threadId: forkId }).pipe(Stream.runCollect);
      assert.isDefined(recorded);
      yield* store.apply(recorded.event);
      const full = yield* store.getThreadProjection(forkId);
      const { projection: window } = yield* store.getThreadSnapshotWindow(forkId, { rowLimit: 20 });
      for (const { visibleTurnItems } of [full, window]) {
        assert.deepEqual(
          visibleTurnItems
            .filter(({ visibility }) => visibility === "inherited")
            .map(({ item }) => item.runId),
          runIds,
        );
      }
      const handoff = yield* ContextHandoffService.readForkHistoryItems(
        store,
        sourceHistory,
        run,
        fork,
      );
      assert.deepEqual(
        handoff.map(({ runId }) => runId),
        runIds,
      );
      const shell = (yield* store.getShellSnapshot()).threads.find(({ id }) => id === forkId);
      assert.equal(shell?.visibleItemCount, runIds.length + 1);
    }
  }).pipe(Effect.provide(EventStoreTestkit.layer.pipe(Layer.provideMerge(layerTest)))),
);

const describeIsolated = it.layer(layerTest, { buildPerTest: true });

describeIsolated("ProjectionStoreV2: recovery and forks", (it) => {
  it.effect("selects only threads with runtime state that needs recovery", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const settledThreadId = ThreadId.make("thread:recovery-candidates:settled");
      const runningThreadId = ThreadId.make("thread:recovery-candidates:running");
      const memberThreadId = ThreadId.make("thread:recovery-candidates:member");
      const childThreadId = ThreadId.make("thread:recovery-candidates:child");
      const rolledBackThreadId = yield* addRolledBackRecoveryCandidate("recovery-candidates");
      const orphanedThreadId = yield* addOrphanedRecoveryCandidate("recovery-candidates");
      const projectId = ProjectId.make("project:recovery-candidates");
      const makeThread = (threadId: ThreadId) =>
        threadFixture({
          createdBy: "user" as const,
          creationSource: "web" as const,
          id: threadId,
          projectId,
          title: "Recovery candidate",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdAt: now,
        });

      for (const threadId of [settledThreadId, runningThreadId, memberThreadId, childThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:recovery-candidates:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
      }

      const runId = RunId.make("run:recovery-candidates:running");
      const rootNodeId = NodeId.make("node:recovery-candidates:running");
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:run-created"),
        type: "run.created",
        threadId: runningThreadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId: runningThreadId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make("message:recovery-candidates:running"),
          rootNodeId,
          status: "running",
          requestedAt: now,
          startedAt: now,
        }),
      });

      const memberId = NodeId.make("node:recovery-candidates:member");
      const childRootNodeId = NodeId.make("node:recovery-candidates:child-root");
      const nativeTaskRef = { driver, nativeId: "workflow:agent:1", strength: "strong" as const };
      const memberNode = {
        id: memberId,
        threadId: memberThreadId,
        runId: null,
        parentNodeId: NodeId.make("node:recovery-candidates:coordinator-root"),
        rootNodeId: NodeId.make("node:recovery-candidates:coordinator-root"),
        kind: "subagent" as const,
        status: "running" as const,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: nativeTaskRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:member"),
        type: "subagent.updated",
        threadId: memberThreadId,
        nodeId: memberId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: subagentFixture({
          id: memberId,
          threadId: memberThreadId,
          runId: null,
          parentNodeId: memberNode.parentNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          childThreadId,
          nativeTaskRef,
          prompt: "Do the work",
          title: "Member",
          status: "running",
          startedAt: now,
          updatedAt: now,
        }),
      });
      for (const [threadId, node] of [
        [memberThreadId, memberNode],
        [
          childThreadId,
          {
            ...memberNode,
            id: childRootNodeId,
            threadId: childThreadId,
            parentNodeId: null,
            rootNodeId: childRootNodeId,
            kind: "root_turn" as const,
          },
        ],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:recovery-candidates:node:${node.id}`),
          type: "node.updated",
          threadId,
          nodeId: node.id,
          driver,
          occurredAt: now,
          payload: node,
        });
      }

      const recoveryThreadIds = yield* projectionStore.getRecoveryThreadIds("runtime");
      assert.include(recoveryThreadIds, runningThreadId);
      assert.include(recoveryThreadIds, orphanedThreadId);
      assert.include(recoveryThreadIds, memberThreadId);
      assert.include(recoveryThreadIds, childThreadId);
      assert.notInclude(recoveryThreadIds, settledThreadId);
      assert.notInclude(recoveryThreadIds, rolledBackThreadId);
      const memberRecovery = yield* projectionStore.getRuntimeRecoveryProjection(memberThreadId);
      const childRecovery = yield* projectionStore.getRuntimeRecoveryProjection(childThreadId);
      assert.deepEqual(
        memberRecovery.subagents.map((subagent) => subagent.id),
        [memberId],
      );
      assert.deepEqual(
        memberRecovery.nodes.map((node) => node.id),
        [memberId],
      );
      assert.deepEqual(
        childRecovery.nodes.map((node) => node.id),
        [childRootNodeId],
      );
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:member-cancelled"),
        type: "subagent.updated",
        threadId: memberThreadId,
        nodeId: memberId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...memberRecovery.subagents[0]!,
          status: "cancelled",
          completedAt: now,
          updatedAt: now,
        },
      });
      assert.include(yield* projectionStore.getRecoveryThreadIds("runtime"), childThreadId);
    }),
  );

  it.effect("projects only the latest failed root turn's limit into SQL and memory shells", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("limit-shell");
      const otherThreadId = yield* addRolledBackRecoveryCandidate("other-limit-shell");
      const original = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const limitItem = {
        id: TurnItemId.make("limit-shell:error"),
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "failed" as const,
        title: "Usage limit reached",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error" as const,
        failure: {
          class: "usage_limit" as const,
          message: "Plan limit reached.",
          resetAt: "2099-01-01T00:00:00.000Z",
          code: "usageLimitExceeded",
          retryable: null,
        },
      };
      const applyRun = (status: typeof original.status, rootNodeId = original.rootNodeId) =>
        store.apply({
          id: EventId.make(`event:limit-shell:run:${status}:${rootNodeId}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...original, rootNodeId, status },
        });
      const assertSummary = Effect.fnUntraced(function* (
        lastError: string | null,
        lastErrorClass: string | null,
      ) {
        const projection = yield* store.getThreadProjection(threadId);
        const memoryShell = threadShellFromProjection(projection);
        const shells = yield* store.getShellSnapshot();
        const sqlShell = shells.threads.find((row) => row.id === threadId)!;
        for (const shell of [memoryShell, sqlShell]) {
          assert.equal(shell.lastError, lastError);
          assert.equal(shell.lastErrorClass, lastErrorClass);
          assert.equal(
            shell.usageLimitResetAt,
            lastErrorClass === "usage_limit" ? "2099-01-01T00:00:00.000Z" : null,
          );
        }
        assert.isUndefined(shells.threads.find((row) => row.id === otherThreadId)!.lastErrorClass);
        const candidates = yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
        });
        const candidate = candidates.find((row) => row.id === threadId);
        if (lastErrorClass === "usage_limit") {
          assert.deepEqual(candidate, {
            id: sqlShell.id,
            status: sqlShell.status,
            lastErrorClass: sqlShell.lastErrorClass,
            usageLimitResetAt: sqlShell.usageLimitResetAt,
            latestRunId: sqlShell.latestRunId,
            latestRunCompletedAt: sqlShell.latestRunCompletedAt,
            updatedAt: sqlShell.updatedAt,
            archivedAt: sqlShell.archivedAt,
            settledOverride: sqlShell.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: sqlShell.limitRecovery ?? null,
          });
        } else assert.isUndefined(candidate);
        assert.isUndefined(candidates.find((row) => row.id === otherThreadId));
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: limitItem,
      });
      yield* applyRun("failed");
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedRunId = RunId.make("run:limit-shell:queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:queued"),
        type: "run.created",
        threadId,
        runId: queuedRunId,
        nodeId: NodeId.make("node:limit-shell:queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: queuedRunId,
          ordinal: original.ordinal + 1,
          rootNodeId: NodeId.make("node:limit-shell:queued"),
          userMessageId: MessageId.make("message:limit-shell:queued"),
          status: "queued",
          startedAt: null,
          completedAt: null,
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedProjection = yield* store.getThreadProjection(threadId);
      const queuedMemoryShell = threadShellFromProjection(queuedProjection);
      const queuedSqlShell = (yield* store.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      assert.equal(queuedMemoryShell.status, "failed");
      assert.equal(queuedMemoryShell.latestRunId, original.id);
      assert.equal(queuedSqlShell.status, "failed");
      assert.equal(queuedSqlShell.latestRunId, original.id);
      assert.equal(queuedProjection.runs.find((run) => run.id === queuedRunId)?.status, "queued");
      const cancelledRunId = RunId.make("run:limit-shell:cancelled-queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued"),
        type: "run.created",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: cancelledRunId,
          ordinal: original.ordinal + 2,
          rootNodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          userMessageId: MessageId.make("message:limit-shell:cancelled-queued"),
          status: "cancelled",
          startedAt: null,
          completedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued-message"),
        type: "turn-item.updated",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        occurredAt: now,
        payload: turnItemFixture({
          createdBy: "user",
          creationSource: "web",
          id: TurnItemId.make("limit-shell:cancelled-queued-message"),
          threadId,
          runId: cancelledRunId,
          nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          ordinal: 3,
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: MessageId.make("message:limit-shell:cancelled-queued"),
          inputIntent: "turn_start",
          text: "cancelled before the provider started",
          attachments: [],
        }),
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const aheadRunId = RunId.make("run:limit-shell:ran-ahead");
      yield* store.apply({
        id: EventId.make("event:limit-shell:ran-ahead"),
        type: "run.created",
        threadId,
        runId: aheadRunId,
        nodeId: NodeId.make("node:limit-shell:ran-ahead"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: aheadRunId,
          ordinal: original.ordinal + 3,
          rootNodeId: NodeId.make("node:limit-shell:ran-ahead"),
          userMessageId: MessageId.make("message:limit-shell:ran-ahead"),
          status: "completed",
          startedAt: DateTime.subtract(now, { minutes: 10 }),
          completedAt: DateTime.subtract(now, { minutes: 5 }),
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${aheadRunId}`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${queuedRunId}`;
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${cancelledRunId}`;
      const [originalRow] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
      for (const archivedAt of [DateTime.formatIso(now), null]) {
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET archived_at = ${archivedAt}
          WHERE thread_id = ${threadId}`;
        assert.strictEqual(
          (yield* store.getLimitRecoveryCandidates({ now, autoResume: true })).some(
            (row) => row.id === threadId,
          ),
          archivedAt === null,
        );
      }
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledOverride', 'settled')
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${threadId}`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('limit-shell:malformed-error', ${threadId}, ${original.id}, ${original.rootNodeId},
          99, 'error', 'failed', '2999-01-01T00:00:00.000Z', '{broken')`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'limit-shell:malformed-error'`;
      const recoveryOptions = { now, autoResume: false };
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates(recoveryOptions)).find(
          (row) => row.id === threadId,
        ),
      );
      const reset = DateTime.makeUnsafe(limitItem.failure.resetAt);
      const recovery = {
        runId: original.id,
        resetAt: limitItem.failure.resetAt,
        autoResume: true,
        requestId: CommandId.make("recovery:choice"),
      };
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.limitRecovery', json(${encodeUnknownJsonString(recovery)}))
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, autoResume: true })).find(
          (row) => row.id === threadId,
        ),
      );
      assert.strictEqual(yield* store.getLimitRecoveryWakeAt(now), DateTime.toEpochMillis(reset));
      assert.isNull(yield* store.getLimitRecoveryWakeAt(reset));
      const due = (yield* store.getLimitRecoveryCandidates({
        ...recoveryOptions,
        now: reset,
      })).find((row) => row.id === threadId)!;
      assert.deepEqual(due.limitRecovery, recovery);
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('limit-shell:pending-request', ${threadId}, ${original.rootNodeId}, 'approval', 'pending', ${DateTime.formatIso(now)}, '{}')`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id = 'limit-shell:pending-request'`;
      // A snooze stored before snoozing was removed no longer holds an armed resume.
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', ${DateTime.formatIso(DateTime.add(reset, { minutes: 1 }))})
        WHERE thread_id = ${threadId}`;
      assert.strictEqual(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        )?.id,
        threadId,
      );
      assert.isNull(yield* store.getLimitRecoveryWakeAt(reset));
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.limitRecovery.autoResume', json('false'))
        WHERE thread_id = ${threadId}`;
      assert.isNull(yield* store.getLimitRecoveryWakeAt(now));
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          now: reset,
          autoResume: true,
        })).find((row) => row.id === threadId),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      const session = {
        id: ProviderSessionId.make("session:limit-shell:shared"),
        driver,
        providerInstanceId,
        status: "ready" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      for (const boundThreadId of [threadId, otherThreadId]) {
        yield* store.apply({
          id: EventId.make(`event:limit-shell:bind:${boundThreadId}`),
          type: "provider-session.attached",
          threadId: boundThreadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-failed"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: { ...session, status: "error", lastError: "Provider process exited." },
      });
      yield* assertSummary("Provider process exited.", null);
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-recovered"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: session,
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:child-error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:child-error"),
          nodeId: NodeId.make("child-node"),
          ordinal: 3,
          failure: { ...limitItem.failure, class: "provider_error", message: "Child failed." },
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:replacement"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:replacement"),
          ordinal: 4,
          failure: { ...limitItem.failure, class: "provider_error", message: "Provider failed." },
        },
      });
      yield* assertSummary("Provider failed.", "provider_error");
      for (const status of [
        "running",
        "completed",
        "interrupted",
        "cancelled",
        "rolled_back",
      ] as const) {
        yield* applyRun(status);
        yield* assertSummary(null, null);
      }
      yield* applyRun("failed", NodeId.make("new-attempt-root"));
      yield* assertSummary(null, null);
    }),
  );

  it.effect("excludes children of put-away parents from automatic limit recovery", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      type ParentState = "settled" | "archived" | "deleted" | null;
      const threadPayload = (
        threadId: ThreadId,
        parentThreadId: ThreadId | null,
        state: ParentState,
      ) =>
        ({
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:settled-parent-limit"),
          title: "Settled parent limit recovery",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: parentThreadId === null ? null : "subagent",
            rootThreadId: parentThreadId ?? threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: state === "archived" ? now : null,
          settledOverride: state === "settled" ? ("settled" as const) : null,
          settledAt: state === "settled" ? now : null,
          lastVisitedAt: null,
          deletedAt: state === "deleted" ? now : null,
        }) as const;
      const createThread = (
        threadId: ThreadId,
        parentThreadId: ThreadId | null,
        state: ParentState,
      ) =>
        store.apply({
          id: EventId.make(`event:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadPayload(threadId, parentThreadId, state),
        });
      const addLimitedChild = Effect.fnUntraced(function* (name: string, parentState: ParentState) {
        const parentId = ThreadId.make(`thread:settled-parent-limit:${name}:parent`);
        const childId = ThreadId.make(`thread:settled-parent-limit:${name}:child`);
        const runId = RunId.make(`run:settled-parent-limit:${name}`);
        const rootNodeId = NodeId.make(`node:settled-parent-limit:${name}`);
        yield* createThread(parentId, null, parentState);
        yield* createThread(childId, parentId, null);
        const run = runFixture({
          id: runId,
          threadId: childId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make(`message:settled-parent-limit:${name}`),
          rootNodeId,
          status: "failed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        });
        yield* store.apply({
          id: EventId.make(`event:settled-parent-limit:${name}:run`),
          type: "run.created",
          threadId: childId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: run,
        });
        yield* store.apply({
          id: EventId.make(`event:settled-parent-limit:${name}:error`),
          type: "turn-item.updated",
          threadId: childId,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make(`item:settled-parent-limit:${name}:error`),
            threadId: childId,
            runId,
            nodeId: rootNodeId,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Plan limit reached.",
              resetAt,
              code: "usageLimitExceeded",
              retryable: null,
            },
          }),
        });
        return childId;
      });
      const settledParentChild = yield* addLimitedChild("settled", "settled");
      const archivedParentChild = yield* addLimitedChild("archived", "archived");
      const deletedParentChild = yield* addLimitedChild("deleted", "deleted");
      const activeParentChild = yield* addLimitedChild("active", null);
      const children = [
        settledParentChild,
        archivedParentChild,
        deletedParentChild,
        activeParentChild,
      ];
      for (const options of [
        { now, autoResume: true },
        { now, autoResume: true, autoSwitch: true },
      ]) {
        const armed = (yield* store.getLimitRecoveryCandidates(options))
          .filter((row) => children.includes(row.id))
          .filter(
            (row) =>
              limitRecoveryCommand(row, options.autoResume, DateTime.toEpochMillis(now))?.type ===
              "thread.metadata.update",
          )
          .map((row) => row.id);
        assert.deepEqual(
          armed,
          [activeParentChild],
          `only the child of the open parent is armed (${JSON.stringify(options)})`,
        );
      }
      yield* store.apply({
        id: EventId.make("event:settled-parent-limit:settled:armed"),
        type: "thread.metadata-updated",
        threadId: settledParentChild,
        occurredAt: now,
        payload: {
          ...threadPayload(
            settledParentChild,
            ThreadId.make("thread:settled-parent-limit:settled:parent"),
            null,
          ),
          limitRecovery: {
            runId: RunId.make("run:settled-parent-limit:settled"),
            resetAt,
            autoResume: true,
          },
        },
      });
      const afterReset = DateTime.add(now, { hours: 2 });
      const resumed = (yield* store.getLimitRecoveryCandidates({
        now: afterReset,
        autoResume: true,
        autoSwitch: true,
      })).find((row) => row.id === settledParentChild);
      assert.isUndefined(resumed);
    }),
  );

  it.effect("projects one shared provider session into multiple thread bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-shared-provider-session");
      const firstThreadId = ThreadId.make("thread:projection-shared-provider-session:first");
      const secondThreadId = ThreadId.make("thread:projection-shared-provider-session:second");
      const providerSessionId = ProviderSessionId.make(
        "provider-session:projection-shared-provider-session",
      );
      const makeThread = (threadId: ThreadId) =>
        threadFixture({
          createdBy: "user" as const,
          creationSource: "web" as const,
          id: threadId,
          projectId,
          title: "Shared provider session",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdAt: now,
        });
      const session = {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "error" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: "provider process exited",
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-thread"),
        type: "thread.created",
        threadId: firstThreadId,
        occurredAt: now,
        payload: makeThread(firstThreadId),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:second-thread"),
        type: "thread.created",
        threadId: secondThreadId,
        occurredAt: now,
        payload: makeThread(secondThreadId),
      });
      for (const [threadId, suffix] of [
        [firstThreadId, "first"],
        [secondThreadId, "second"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shared-provider-session:${suffix}-binding`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }

      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getShellSnapshot()).threads
          .filter((thread) => thread.id === firstThreadId || thread.id === secondThreadId)
          .map((thread) => ({
            id: thread.id,
            lastError: thread.lastError,
          })),
        [
          { id: firstThreadId, lastError: "provider process exited" },
          { id: secondThreadId, lastError: "provider process exited" },
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-detached"),
        type: "provider-session.detached",
        threadId: firstThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now },
      });

      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions,
        0,
      );
      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions,
        1,
      );
    }),
  );

  it.effect("looks up a thread's last provider error through its own session bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { minutes: 1 });
      const projectId = ProjectId.make("project:projection-session-error-lookup");
      const attachErroredSession = Effect.fnUntraced(function* (
        name: string,
        lastError: string,
        updatedAt: DateTime.Utc,
      ) {
        const threadId = ThreadId.make(`thread:projection-session-error-lookup:${name}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId,
            title: name,
            providerInstanceId,
            modelSelection,
            createdAt: now,
          }),
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:session`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: updatedAt,
          payload: {
            id: ProviderSessionId.make(`provider-session:projection-session-error-lookup:${name}`),
            driver,
            providerInstanceId,
            status: "error",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: updatedAt,
            updatedAt,
            lastError,
          },
        });
        return threadId;
      });

      const failure = {
        class: "usage_limit" as const,
        message: "Plan limit reached.",
        resetAt: "2099-01-01T00:00:00.000Z",
        code: "usageLimitExceeded",
        retryable: null,
      };
      const threadId = yield* attachErroredSession("own", failure.message, now);
      const runId = RunId.make("run:projection-session-error-lookup:own");
      const rootNodeId = NodeId.make("node:projection-session-error-lookup:own");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:run"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make("message:projection-session-error-lookup:own"),
          rootNodeId,
          status: "failed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: turnItemFixture({
          id: TurnItemId.make("projection-session-error-lookup:own:error"),
          threadId,
          runId,
          nodeId: rootNodeId,
          ordinal: 1,
          status: "failed",
          title: "Usage limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure,
        }),
      });
      for (let index = 0; index < 24; index++) {
        yield* attachErroredSession(`other-${index}`, "other session failed", later);
      }

      const { statements, tracer } = traceSqlStatements();
      const shell = yield* projectionStore.getShellSnapshot().pipe(Effect.withTracer(tracer));
      assert.equal(
        shell.threads.find((thread) => thread.id === threadId)?.lastError,
        failure.message,
      );
      const candidates = yield* projectionStore
        .getLimitRecoveryCandidates({ now, autoResume: true })
        .pipe(Effect.withTracer(tracer));
      const candidate = candidates.find((row) => row.id === threadId);
      assert.isDefined(candidate);
      assert.include(candidate, {
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: failure.resetAt,
        latestRunId: runId,
      });

      for (const marker of ["AS blocking_failure_payload_json", "AS failure_payload_json"]) {
        const statement = statements.find((query) => query.includes(marker));
        assert.isDefined(statement, marker);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        if (marker === "AS failure_payload_json") {
          assert.include(
            plan.join("\n"),
            "orchestration_v2_projection_turn_items_usage_limit_idx",
            marker,
          );
        }
        const bindingLookup = plan.findIndex((detail) => detail.startsWith("SEARCH binding "));
        const sessionLookup = plan.findIndex((detail) => detail.startsWith("SEARCH session "));
        assert.isAtLeast(bindingLookup, 0, marker);
        assert.include(
          plan[bindingLookup],
          "orchestration_v2_projection_provider_session_bindings_thread_idx (thread_id=?)",
        );
        assert.isAbove(sessionLookup, bindingLookup, marker);
        assert.include(plan[sessionLookup], "(provider_session_id=?)");
        const errorLookups = plan.filter(
          (detail) =>
            /^SEARCH (?:item|error) /.test(detail) && !detail.includes("(turn_item_id=?)"),
        );
        assert.lengthOf(errorLookups, marker.includes("blocking") ? 2 : 1, marker);
        for (const errorLookup of errorLookups) {
          assert.include(errorLookup, "turn_items_failed_error_idx");
          assert.include(errorLookup, "(thread_id=? AND run_id=? AND node_id=?)");
        }
      }
    }),
  );

  it.effect("derives usage-limit observations from failed runs' latest root errors", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(now));
      const projectId = ProjectId.make("project:projection-usage-limit-observations");
      const prefix = "projection-usage-limit-observations";
      const otherInstance = ProviderInstanceId.make("codex-other");
      const transportError: OrchestrationV2ProviderFailure = {
        class: "transport_error",
        message: "Connection lost. Send a message to continue.",
        code: "connection_lost",
        retryable: true,
      };
      const failedRun = Effect.fnUntraced(function* (options: {
        readonly name: string;
        readonly resetAt: string;
        readonly instanceId?: ProviderInstanceId;
        readonly model?: string;
        readonly completedAt?: DateTime.Utc | null;
        readonly status?: "failed" | "rolled_back" | "cancelled";
        readonly rootItem?: boolean;
        readonly laterFailure?: OrchestrationV2ProviderFailure;
        readonly laterUpdatedAt?: DateTime.Utc;
      }) {
        const threadId = ThreadId.make(`thread:${prefix}:${options.name}`);
        const runId = RunId.make(`run:${prefix}:${options.name}`);
        const rootNodeId = NodeId.make(`node:${prefix}:${options.name}`);
        const selection = {
          instanceId: options.instanceId ?? providerInstanceId,
          model: options.model ?? modelSelection.model,
        };
        const completedAt = options.completedAt === undefined ? now : options.completedAt;
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:${options.name}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId,
            title: options.name,
            providerInstanceId: selection.instanceId,
            modelSelection: selection,
            createdAt: now,
          }),
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:${options.name}:run`),
          type: "run.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: selection.instanceId,
          occurredAt: now,
          payload: runFixture({
            id: runId,
            threadId,
            providerInstanceId: selection.instanceId,
            modelSelection: selection,
            userMessageId: MessageId.make(`message:${prefix}:${options.name}`),
            rootNodeId,
            status: options.status ?? "failed",
            requestedAt: now,
            startedAt: now,
            completedAt,
          }),
        });
        const rootError = (item: {
          readonly id: string;
          readonly ordinal: number;
          readonly updatedAt: DateTime.Utc;
          readonly failure: OrchestrationV2ProviderFailure;
        }) =>
          projectionStore.apply({
            id: EventId.make(`event:${prefix}:${options.name}:${item.id}`),
            type: "turn-item.updated",
            threadId,
            occurredAt: item.updatedAt,
            payload: turnItemFixture({
              id: TurnItemId.make(`${prefix}:${options.name}:${item.id}`),
              threadId,
              runId,
              nodeId:
                options.rootItem === false
                  ? NodeId.make(`node:${prefix}:${options.name}:child`)
                  : rootNodeId,
              ordinal: item.ordinal,
              status: "failed",
              title: item.failure.message,
              startedAt: now,
              completedAt: completedAt ?? now,
              updatedAt: item.updatedAt,
              type: "error",
              failure: item.failure,
            }),
          });
        yield* rootError({
          id: "error",
          ordinal: 1,
          updatedAt: now,
          failure: {
            class: "usage_limit",
            message: "Usage limit reached",
            resetAt: options.resetAt,
            code: "usageLimitExceeded",
            retryable: null,
          },
        });
        if (options.laterFailure !== undefined) {
          yield* rootError({
            id: "later-error",
            ordinal: 2,
            updatedAt: options.laterUpdatedAt ?? DateTime.add(now, { seconds: 1 }),
            failure: options.laterFailure,
          });
        }
      });

      // The +08:00 reset sorts later as text but is the earlier time.
      yield* failedRun({ name: "offset", resetAt: "2099-01-01T20:00:00+08:00" });
      yield* failedRun({ name: "latest", resetAt: "2099-01-01T13:00:00.000Z" });
      yield* failedRun({
        name: "other-instance",
        resetAt: "2099-01-02T00:00:00.000Z",
        instanceId: otherInstance,
      });
      yield* failedRun({
        name: "other-model",
        resetAt: "2099-01-03T00:00:00.000Z",
        model: "other-model",
      });
      for (const excluded of [
        { name: "non-root", rootItem: false },
        { name: "rolled-back", status: "rolled_back" as const },
        { name: "cancelled", status: "cancelled" as const },
        { name: "expired", resetAt: "2000-01-01T00:00:00.000Z" },
        // Later than now, but not later than the run's completion.
        {
          name: "at-completion",
          resetAt: "2099-01-01T01:00:00.000Z",
          completedAt: DateTime.add(now, { hours: 2 }),
        },
        { name: "never-completed", completedAt: null },
        // A later root error of another class is the one the task result would report.
        { name: "superseded", laterFailure: transportError },
        // Within one instant the later ordinal wins, as latestRootProviderFailure reads it.
        { name: "superseded-same-instant", laterFailure: transportError, laterUpdatedAt: now },
      ]) {
        yield* failedRun({
          resetAt: "2099-06-01T00:00:00.000Z",
          model: excluded.name,
          ...excluded,
        });
      }
      // Legacy rows without a model or with a malformed payload yield nothing and break nothing.
      const legacyRuns: Array<{ readonly runId: RunId; readonly payloadJson: string }> = [];
      for (const [name, payload] of [
        ["no-model", "json_remove(payload_json, '$.modelSelection')"],
        ["malformed-payload", "'{not json'"],
      ] as const) {
        yield* failedRun({ name, resetAt: "2099-06-01T00:00:00.000Z" });
        const runId = RunId.make(`run:${prefix}:${name}`);
        const [row] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
        `;
        legacyRuns.push({ runId, payloadJson: row!.payload_json });
        yield* sql`
          UPDATE orchestration_v2_projection_runs SET payload_json = ${sql.literal(payload)}
          WHERE run_id = ${runId}
        `;
      }
      // The file shares one database, so no row may stay unreadable to the tests after this one.
      const restoreLegacyRuns = Effect.forEach(
        legacyRuns,
        ({ runId, payloadJson }) =>
          sql`UPDATE orchestration_v2_projection_runs SET payload_json = ${payloadJson} WHERE run_id = ${runId}`,
      );

      const { statements, tracer } = traceSqlStatements();
      const observations = yield* projectionStore
        .getUsageLimitObservations(now)
        .pipe(Effect.withTracer(tracer));
      yield* restoreLegacyRuns;
      const key = (observation: { readonly instance: string; readonly model: string }) =>
        JSON.stringify([observation.instance, observation.model]);
      assert.deepEqual(
        [...observations]
          .map(({ providerInstanceId: instance, model, limitedUntil }) => ({
            instance,
            model,
            limitedUntil,
          }))
          .sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0)),
        [
          {
            instance: providerInstanceId,
            model: modelSelection.model,
            limitedUntil: "2099-01-01T13:00:00.000Z",
          },
          {
            instance: providerInstanceId,
            model: "other-model",
            limitedUntil: "2099-01-03T00:00:00.000Z",
          },
          {
            instance: otherInstance,
            model: modelSelection.model,
            limitedUntil: "2099-01-02T00:00:00.000Z",
          },
        ],
      );
      const statement = statements.find((query) => query.includes("AS limited_until"));
      assert.isDefined(statement);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${statement}`,
      )).map((row) => row.detail);
      assert.include(plan.join("\n"), "orchestration_v2_projection_turn_items_usage_limit_idx");
      // The latest-root-error lookup is an index search, never a scan of a run's items.
      assert.match(
        plan.join("\n"),
        /SEARCH later USING (?:COVERING )INDEX orchestration_v2_projection_turn_items_failed_error_idx/,
      );
    }),
  );

  it.effect("selects the latest waiting secret only from active runs", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const suffix = "shell-pending-secret";
      const threadId = yield* addRolledBackRecoveryCandidate(suffix);
      const runId = RunId.make(`run:${suffix}:rolled-back`);
      const nodeId = NodeId.make(`node:${suffix}:rolled-back`);
      const now = yield* DateTime.now;
      const addSecret = (id: string, ordinal: number, status: "waiting" | "completed") =>
        projectionStore.apply({
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId,
            ordinal,
            status,
            startedAt: now,
            completedAt: null,
            updatedAt: DateTime.add(now, { seconds: ordinal }),
            type: "secret_request",
            label: "Test credential",
            reason: "Test pending input",
            secretStatus: status === "waiting" ? "pending" : "saved",
          }),
        });
      yield* addSecret("secret:a", 2, "waiting");
      yield* addSecret("secret:b", 3, "waiting");
      yield* addSecret("secret:c", 4, "completed");

      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET status = 'running', payload_json = json_set(payload_json, '$.status', 'running')
        WHERE run_id = ${runId}
      `;
      yield* assertShellIndexCoversShells();
      const secretOnlyShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const secretOnlyProjection = yield* projectionStore.getThreadProjection(threadId);
      for (const shell of [secretOnlyShell, threadShellFromProjection(secretOnlyProjection)]) {
        assert.equal(shell?.pendingRuntimeRequest?.id, "secret:b");
        assert.isTrue(shell?.pendingRuntimeRequest?.blocking);
        assert.isTrue(shell?.pendingRuntimeRequest?.userOnly);
      }

      const requestId = RuntimeRequestId.make(`request:${suffix}:async`);
      yield* projectionStore.apply({
        id: EventId.make(`event:${suffix}:async`),
        type: "runtime-request.updated",
        threadId,
        runId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: DateTime.subtract(now, { seconds: 1 }),
          resolvedAt: null,
        },
      });

      for (const responseCapability of [
        { type: "live", providerSessionId: ProviderSessionId.make("session:pending-secret") },
        { type: "message" },
      ] as const) {
        for (const fresh of [true, false]) {
          yield* projectionStore.apply({
            id: EventId.make("event:" + suffix + ":fresh-" + fresh),
            type: "runtime-request.updated",
            threadId,
            runId,
            nodeId,
            driver,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability,
              createdAt: fresh
                ? DateTime.add(now, { seconds: 5 })
                : DateTime.subtract(now, { seconds: 1 }),
              resolvedAt: null,
            },
          });
          for (const shell of [
            (yield* projectionStore.getShellSnapshot()).threads.find(
              (thread) => thread.id === threadId,
            ),
            threadShellFromProjection(yield* projectionStore.getThreadProjection(threadId)),
          ]) {
            assert.equal(shell?.pendingRuntimeRequest?.id, fresh ? requestId : "secret:b");
          }
        }
      }

      for (const status of [
        "preparing",
        "starting",
        "running",
        "waiting",
        "completed",
        "rolled_back",
      ]) {
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
          WHERE run_id = ${runId}
        `;
        const shell = yield* projectionStore.getShellSnapshot();
        const thread = shell.threads.find((candidate) => candidate.id === threadId);
        assert.isDefined(thread);
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const memoryShell = threadShellFromProjection(projection);
        const terminal = status === "completed" || status === "rolled_back";
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.id, memoryShell.pendingRuntimeRequest?.id],
          terminal ? [requestId, requestId] : ["secret:b", "secret:b"],
        );
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.blocking, memoryShell.pendingRuntimeRequest?.blocking],
          terminal ? [false, false] : [true, true],
        );
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.userOnly, memoryShell.pendingRuntimeRequest?.userOnly],
          terminal ? [undefined, undefined] : [true, true],
        );
      }
    }),
  );

  it.effect("counts only run-backed history inherited by fork shells and excludes side chats", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-imported-fork-shell");
      const sourceThreadId = ThreadId.make("thread:projection-imported-fork-shell:source");
      const targetThreadId = ThreadId.make("thread:projection-imported-fork-shell:target");
      const sideChatThreadId = ThreadId.make("thread:projection-imported-fork-shell:side-chat");
      const sourceRunId = RunId.make("run:projection-imported-fork-shell:source");
      const rootNodeId = NodeId.make("node:projection-imported-fork-shell:source");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: threadFixture({
          createdBy: "system",
          creationSource: "server",
          id: sourceThreadId,
          projectId,
          title: "Imported fork source",
          providerInstanceId,
          modelSelection,
          historyOrigin: "v1_import",
          createdAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:source-run"),
        type: "run.created",
        threadId: sourceThreadId,
        runId: sourceRunId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: runFixture({
          id: sourceRunId,
          threadId: sourceThreadId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make("message:projection-imported-fork-shell:run"),
          rootNodeId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });

      for (const [threadId, sideChat] of [
        [targetThreadId, false],
        [sideChatThreadId, true],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-imported-fork-shell:created:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId,
            title: "Imported fork target",
            providerInstanceId,
            modelSelection,
            lineage: {
              parentThreadId: sourceThreadId,
              relationshipToParent: "fork",
              rootThreadId: sourceThreadId,
              sideChat,
            },
            forkedFrom: {
              type: "run",
              threadId: sourceThreadId,
              runId: sourceRunId,
            },
            createdAt: now,
          }),
        });
      }

      const applyAssistantItem = (suffix: string, runId: RunId | null, ordinal: number) =>
        projectionStore.apply({
          id: EventId.make(`event:projection-imported-fork-shell:item:${suffix}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          ...(runId === null ? {} : { runId }),
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make(`turn-item:projection-imported-fork-shell:${suffix}`),
            threadId: sourceThreadId,
            runId,
            nodeId: null,
            ordinal,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:projection-imported-fork-shell:${suffix}`),
            text: suffix,
            streaming: false,
          }),
        });

      yield* applyAssistantItem("imported-one", null, 1);
      yield* applyAssistantItem("imported-two", null, 2);
      yield* applyAssistantItem("native-run", sourceRunId, 3);

      const shell = yield* projectionStore.getShellSnapshot();
      const targetShell = shell.threads.find((thread) => thread.id === targetThreadId);
      const targetProjection = yield* projectionStore.getThreadProjection(targetThreadId);

      assert.isDefined(targetShell);
      assert.equal(targetShell.itemCount, 0);
      assert.equal(targetShell.visibleItemCount, 2);
      assert.deepEqual(
        targetProjection.visibleTurnItems.map(({ item }) =>
          item.type === "assistant_message" ? item.text : item.type,
        ),
        ["native-run", "fork"],
      );
      const snapshot = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(snapshot.projection.visibleTurnItems, targetProjection.visibleTurnItems);

      const sideChatShell = shell.threads.find((thread) => thread.id === sideChatThreadId);
      assert.equal(sideChatShell?.visibleItemCount, 0);
      const sideChatProjection = yield* projectionStore.getThreadProjection(sideChatThreadId);
      assert.deepEqual(sideChatProjection.visibleTurnItems, []);
      const sideChatTimeline = yield* projectionStore.getTimelinePage(sideChatThreadId, {
        limit: 20,
        view: "activity",
      });
      assert.equal(sideChatTimeline.totalItems, 0);
    }),
  );

  it.effect("removes rolled back runs from the active visible projection", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-rollback-prune");
      const projectId = ProjectId.make("project:projection-rollback-prune");
      const runId = RunId.make("run:projection-rollback-prune");
      const attemptId = RunAttemptId.make("attempt:projection-rollback-prune");
      const rootNodeId = NodeId.make("node:projection-rollback-prune:root");
      const assistantNodeId = NodeId.make("node:projection-rollback-prune:assistant");
      const providerThreadId = ProviderThreadId.make("provider-thread:projection-rollback-prune");
      const providerTurnId = ProviderTurnId.make("provider-turn:projection-rollback-prune");
      const userMessageId = MessageId.make("message:projection-rollback-prune:user");
      const assistantMessageId = MessageId.make("message:projection-rollback-prune:assistant");
      const userTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:user");
      const assistantTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:assistant");
      const backgroundTurnItemId = TurnItemId.make(
        "turn-item:projection-rollback-prune:background",
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:thread-created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId,
          title: "Projection rollback prune",
          providerInstanceId,
          modelSelection,
          activeProviderThreadId: providerThreadId,
          createdAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        driver,
        occurredAt: now,
        payload: providerThreadFixture({
          id: providerThreadId,
          driver,
          providerInstanceId,
          appThreadId: threadId,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          createdAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-created"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:attempt-created"),
        type: "run-attempt.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: assistantNodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "assistant_message",
          status: "completed",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: messageFixture({
          id: userMessageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          text: "rolled back user",
          createdAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: messageFixture({
          createdBy: "agent",
          creationSource: "provider",
          id: assistantMessageId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          role: "assistant",
          text: "rolled back assistant",
          createdAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: turnItemFixture({
          createdBy: "user",
          creationSource: "web",
          id: userTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          ordinal: 100,
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: "rolled back user",
          attachments: [],
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: turnItemFixture({
          id: assistantTurnItemId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          providerThreadId,
          providerTurnId,
          ordinal: 101,
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: assistantMessageId,
          text: "rolled back assistant",
          streaming: false,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:background-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: turnItemFixture({
          id: backgroundTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          ordinal: 300,
          status: "running",
          title: "rolled back background command",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: "sleep 60",
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-rolled-back"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-rolled-back"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "rolled_back",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);

      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["rolled_back"],
      );
      assert.deepEqual(
        projection.nodes.map((node) => [node.id, node.status]),
        [
          [assistantNodeId, "completed"],
          [rootNodeId, "rolled_back"],
        ],
      );
      assert.lengthOf(projection.providerTurns, 1);
      assert.lengthOf(projection.messages, 2);
      assert.lengthOf(projection.turnItems, 3);
      assert.lengthOf(projection.visibleTurnItems, 0);

      const shell = yield* projectionStore.getShellSnapshot();
      const rolledBackShellThread = shell.threads.find((entry) => entry.id === threadId);
      assert.isDefined(rolledBackShellThread);
      assert.isNull(rolledBackShellThread?.latestVisibleMessage);
      assert.deepEqual(rolledBackShellThread?.pendingBackgroundTasks ?? [], []);
    }),
  );

  it.effect("keeps fork visible items stable after a source run is rolled back", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-fork-source-rollback");
      const sourceThreadId = ThreadId.make("thread:projection-fork-source-rollback:source");
      const targetThreadId = ThreadId.make("thread:projection-fork-source-rollback:target");
      const sourceProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:source",
      );
      const targetProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:target",
      );
      const sourceRun1Id = RunId.make("run:projection-fork-source-rollback:source:1");
      const sourceRun2Id = RunId.make("run:projection-fork-source-rollback:source:2");
      const sourceRun3Id = RunId.make("run:projection-fork-source-rollback:source:3");
      const sourceRun1NodeId = NodeId.make("node:projection-fork-source-rollback:source:1");
      const sourceRun2NodeId = NodeId.make("node:projection-fork-source-rollback:source:2");
      const sourceRun3NodeId = NodeId.make("node:projection-fork-source-rollback:source:3");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: threadFixture({
          id: sourceThreadId,
          projectId,
          title: "Projection fork source rollback source",
          providerInstanceId,
          modelSelection,
          activeProviderThreadId: sourceProviderThreadId,
          createdAt: now,
        }),
      });

      for (const [ordinal, runId, nodeId, promptText, responseText] of [
        [1, sourceRun1Id, sourceRun1NodeId, "source one", "one"],
        [2, sourceRun2Id, sourceRun2NodeId, "source two", "two"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:run-${ordinal}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: runFixture({
            id: runId,
            threadId: sourceThreadId,
            ordinal,
            providerInstanceId,
            modelSelection,
            providerThreadId: sourceProviderThreadId,
            userMessageId: MessageId.make(
              `message:projection-fork-source-rollback:user:${ordinal}`,
            ),
            rootNodeId: nodeId,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
          }),
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:user-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: turnItemFixture({
            createdBy: "user",
            creationSource: "web",
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:user:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            ordinal: ordinal * 100,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: MessageId.make(`message:projection-fork-source-rollback:user:${ordinal}`),
            inputIntent: "turn_start",
            text: promptText,
            attachments: [],
          }),
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:assistant-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:assistant:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            ordinal: ordinal * 100 + 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(
              `message:projection-fork-source-rollback:assistant:${ordinal}`,
            ),
            text: responseText,
            streaming: false,
          }),
        });
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-thread"),
        type: "thread.created",
        threadId: targetThreadId,
        occurredAt: now,
        payload: threadFixture({
          id: targetThreadId,
          projectId,
          title: "Projection fork source rollback target",
          providerInstanceId,
          modelSelection,
          activeProviderThreadId: targetProviderThreadId,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: sourceThreadId,
            runId: sourceRun2Id,
          },
          createdAt: now,
        }),
      });

      const inheritedAssistant = MessageId.make(
        "message:projection-fork-source-rollback:assistant:2",
      );
      const inheritedUser = MessageId.make("message:projection-fork-source-rollback:user:2");
      assert.include(
        yield* projectionStore.getAssistantMessageItem(targetThreadId, inheritedAssistant),
        { threadId: sourceThreadId, type: "assistant_message", messageId: inheritedAssistant },
      );
      assert.isNull(yield* projectionStore.getAssistantMessageItem(targetThreadId, inheritedUser));

      const targetBeforeRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      assert.deepEqual(
        targetBeforeRollback.visibleTurnItems.map((row) => row.item.type),
        ["user_message", "assistant_message", "user_message", "assistant_message", "fork"],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-2-rolled-back"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun2Id,
        nodeId: sourceRun2NodeId,
        driver,
        occurredAt: now,
        payload: runFixture({
          id: sourceRun2Id,
          threadId: sourceThreadId,
          ordinal: 2,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:2"),
          rootNodeId: sourceRun2NodeId,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });

      const sourceMessages = (yield* projectionStore.getThreadRecords(sourceThreadId, ["messages"]))
        .messages;
      assert.deepEqual(
        sourceMessages,
        (yield* projectionStore.getThreadProjection(sourceThreadId)).messages,
      );
      const targetAfterRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
        projectionStore,
        targetAfterRollback.thread,
      );
      assert.deepEqual(
        handoff.map((item) => item.id),
        targetAfterRollback.visibleTurnItems
          .filter((row) => row.visibility === "inherited")
          .map((row) => row.item.id),
      );
      const shellSnapshot = yield* projectionStore.getShellSnapshot();
      for (const shell of [
        yield* projectionStore.getThreadShell(sourceThreadId),
        shellSnapshot.threads.find((thread) => thread.id === sourceThreadId),
      ]) {
        assert.equal(shell?.itemCount, 2);
      }
      for (const shell of [
        yield* projectionStore.getThreadShell(targetThreadId),
        shellSnapshot.threads.find((thread) => thread.id === targetThreadId),
      ]) {
        assert.equal(shell?.visibleItemCount, targetAfterRollback.visibleTurnItems.length);
      }
      const forwardPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
      });
      assert.deepEqual(forwardPage.items, targetAfterRollback.visibleTurnItems.slice(0, 2));
      assert.equal(forwardPage.totalItems, targetAfterRollback.visibleTurnItems.length);
      assert.isTrue(forwardPage.hasMore);
      const followingPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 10,
        afterPosition: 1,
      });
      assert.deepEqual(followingPage.items, targetAfterRollback.visibleTurnItems.slice(2));
      assert.isFalse(followingPage.hasMore);
      assert.isTrue(followingPage.hasEarlier);
      const newestPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
        beforePosition: Number.POSITIVE_INFINITY,
      });
      assert.deepEqual(newestPage.items, targetAfterRollback.visibleTurnItems.slice(-2));
      assert.isFalse(newestPage.hasMore);
      assert.isTrue(newestPage.hasEarlier);
      const earlierPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 10,
        beforePosition: newestPage.items[0]!.position,
      });
      assert.deepEqual(earlierPage.items, targetAfterRollback.visibleTurnItems.slice(0, -2));
      assert.isTrue(earlierPage.hasMore);
      assert.isFalse(earlierPage.hasEarlier);
      const tracedTimelinePage = (limit: number) =>
        Effect.gen(function* () {
          const { statements, tracer } = traceSqlStatements();
          const page = yield* projectionStore
            .getTimelinePage(targetThreadId, { view: "activity", limit })
            .pipe(Effect.withTracer(tracer));
          return { page, statements };
        });
      const singleItemPage = yield* tracedTimelinePage(1);
      const fullPage = yield* tracedTimelinePage(10);
      assert.deepEqual(fullPage.page.items, targetAfterRollback.visibleTurnItems);
      assert.lengthOf(fullPage.statements, singleItemPage.statements.length);

      assert.deepEqual(
        targetAfterRollback.visibleTurnItems.map((row) => [
          row.visibility,
          row.item.type,
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.title,
        ]),
        [
          ["inherited", "user_message", "source one"],
          ["inherited", "assistant_message", "one"],
          ["inherited", "user_message", "source two"],
          ["inherited", "assistant_message", "two"],
          ["synthetic", "fork", "Forked from conversation"],
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-3"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun3Id,
        nodeId: sourceRun3NodeId,
        driver,
        occurredAt: now,
        payload: runFixture({
          id: sourceRun3Id,
          threadId: sourceThreadId,
          ordinal: 4,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:3"),
          rootNodeId: sourceRun3NodeId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      const nowIso = DateTime.formatIso(now);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let index = 0; index < 300; index += 1) {
            const id = `turn-item:projection-fork-source-rollback:post-fork:${index}`;
            const ordinal = index < 10 ? 190 + index : 300 + index;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun3Id}, ${sourceRun3NodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'command_execution',
            'completed', ${nowIso}, ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun3Id,
              nodeId: sourceRun3NodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "post fork",
              input: "echo later",
              output: "later",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
          }
        }),
      );

      const { statements, tracer } = traceSqlStatements();
      const boundedFork = yield* projectionStore
        .getThreadSnapshotWindow(targetThreadId, { rowLimit: 2 })
        .pipe(Effect.withTracer(tracer));
      const retained = statements.filter((statement) =>
        statement.includes("WITH RECURSIVE retained"),
      );
      assert.lengthOf(retained, 1);
      // The settled-leaf index also starts with thread_id, and through it this lookup fetches
      // every node of the thread to check its status.
      const retainedPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${retained[0]}`,
      )).map((row) => row.detail);
      assert.match(
        retainedPlan.find((detail) => detail.startsWith("SEARCH live ")) ?? "",
        /nodes_live_idx/,
        JSON.stringify(retainedPlan),
      );
      assert.lengthOf(
        statements.filter((statement) => statement.includes("SELECT node.payload_json")),
        1,
      );
      assert.lengthOf(boundedFork.projection.turnItems, 0);
      assert.deepEqual(
        boundedFork.projection.visibleTurnItems.map((row) => [row.visibility, row.item.type]),
        [
          ["inherited", "user_message"],
          ["inherited", "assistant_message"],
          ["synthetic", "fork"],
        ],
      );
      const parentPage = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
        anchorItemId: TurnItemId.make("turn-item:projection-fork-source-rollback:assistant:1"),
      });
      assert.deepEqual(
        parentPage.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source one", "one", "fork"],
      );

      const emptyBoundaryRunId = RunId.make(
        "run:projection-fork-source-rollback:source:empty-boundary",
      );
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-boundary-run"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: emptyBoundaryRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
        driver,
        occurredAt: now,
        payload: runFixture({
          id: emptyBoundaryRunId,
          threadId: sourceThreadId,
          ordinal: 3,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make(
            "message:projection-fork-source-rollback:user:empty-boundary",
          ),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${emptyBoundaryRunId})
        WHERE thread_id = ${targetThreadId}
      `;
      const emptyBoundaryFork = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        emptyBoundaryFork.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source two", "two", "fork"],
      );
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${sourceRun2Id})
        WHERE thread_id = ${targetThreadId}
      `;

      const targetRunId = RunId.make("run:projection-fork-source-rollback:target:1");
      const targetNodeId = NodeId.make("node:projection-fork-source-rollback:target:1");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-run"),
        type: "run.updated",
        threadId: targetThreadId,
        runId: targetRunId,
        nodeId: targetNodeId,
        driver,
        occurredAt: now,
        payload: runFixture({
          id: targetRunId,
          threadId: targetThreadId,
          providerInstanceId,
          modelSelection,
          providerThreadId: targetProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:target:1"),
          rootNodeId: targetNodeId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 1; ordinal <= 102; ordinal += 1) {
            const id = `turn-item:projection-fork-source-rollback:target:${ordinal}`;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${targetThreadId}, ${targetRunId}, ${targetNodeId}, ${targetProviderThreadId},
            NULL, NULL, ${ordinal}, 'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: targetThreadId,
              runId: targetRunId,
              nodeId: targetNodeId,
              providerThreadId: targetProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `target ${ordinal}`,
              input: `echo target ${ordinal}`,
              output: "target",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
          }
        }),
      );
      const nestedThreadId = ThreadId.make("thread:projection-fork-source-rollback:nested");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const ordinal of [
            ...Array.from({ length: 99 }, (_, index) => index + 1),
            ...Array.from({ length: 99 }, (_, index) => index + 101),
          ]) {
            const runId = ordinal < 100 ? sourceRun1Id : sourceRun2Id;
            const id = `turn-item:projection-fork-source-rollback:lineage:${ordinal}`;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `lineage ${ordinal}`,
              input: "echo lineage",
              output: "lineage",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
          }
        }),
      );
      const inheritedSupersededNodeId = NodeId.make(
        "node:projection-fork-source-rollback:inherited-superseded",
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:projection-fork-source-rollback:inherited-superseded',
          ${sourceThreadId}, ${sourceRun2Id}, 2, ${inheritedSupersededNodeId}, 'codex',
          ${providerInstanceId}, ${sourceProviderThreadId}, NULL, 'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:projection-fork-source-rollback:inherited-superseded",
            runId: sourceRun2Id,
            attemptOrdinal: 2,
            rootNodeId: inheritedSupersededNodeId,
            providerInstanceId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            reason: "retry",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 201; ordinal <= 300; ordinal += 1) {
            const id = `turn-item:projection-fork-source-rollback:hidden-interrupt:${ordinal}`;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun2Id}, ${inheritedSupersededNodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'run_interrupt_result',
            'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun2Id,
              nodeId: inheritedSupersededNodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "Stopped",
              message: "Stopped",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "run_interrupt_result",
            })}
          )
        `;
          }
        }),
      );
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:nested-thread"),
        type: "thread.created",
        threadId: nestedThreadId,
        occurredAt: now,
        payload: threadFixture({
          id: nestedThreadId,
          projectId,
          title: "Nested bounded fork",
          providerInstanceId,
          modelSelection,
          lineage: {
            parentThreadId: targetThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: targetThreadId, runId: targetRunId },
          createdAt: now,
        }),
      });
      const boundedNested = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        boundedNested.projection.visibleTurnItems.map((row) => row.item.type),
        [
          "user_message",
          "assistant_message",
          "fork",
          "command_execution",
          "command_execution",
          "fork",
        ],
      );

      const nestedInitial = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: yield* projectionStore
          .getThreadSnapshotWindow(nestedThreadId, {
            rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          })
          .pipe(Effect.map((snapshot) => snapshot.projection)),
        snapshotSequence: 1,
      });
      const expectedNestedIds = (yield* projectionStore.getThreadProjection(
        nestedThreadId,
      )).visibleTurnItems.map((row) => String(row.sourceItemId));
      const nestedIds = nestedInitial.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let nestedCursor = nestedInitial.historyCursor;
      let nestedPages = 1;
      while (nestedCursor !== null) {
        const decoded = decodeThreadHistoryCursor(nestedCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          anchorItemId: TurnItemId.make(decoded.si),
          anchorThreadId: ThreadId.make(decoded.st),
        });
        const page = selectHistoryPageFromCursor({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          items: snapshot.projection.visibleTurnItems,
          cursor: nestedCursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        nestedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        nestedCursor = page.nextCursor;
        nestedPages += 1;
      }
      assert.isAtLeast(nestedPages, 3);
      assert.lengthOf(nestedIds, expectedNestedIds.length);
      assert.deepEqual(nestedIds, expectedNestedIds);

      const nestedTurnWindow = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 77,
        userTurnLimit: 10,
      });
      const nestedTurnPage = buildBoundedThreadProjection({
        projection: nestedTurnWindow.projection,
        snapshotSequence: 1,
      });
      const turnPagedIds = nestedTurnPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let turnCursor = nestedTurnPage.historyCursor;
      while (turnCursor !== null) {
        const anchor = decodeThreadHistoryCursor(turnCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: 77,
          userTurnLimit: 20,
          anchorItemId: TurnItemId.make(anchor.si),
          anchorThreadId: ThreadId.make(anchor.st),
        });
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor: turnCursor,
          snapshotSequence: 1,
        });
        turnPagedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        turnCursor = page.nextCursor;
      }
      assert.deepEqual(turnPagedIds, expectedNestedIds);
      const fullNested = yield* projectionStore.getThreadProjection(nestedThreadId);
      const nestedForward = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "activity",
        limit: expectedNestedIds.length + 1,
      });
      assert.deepEqual(nestedForward.items, fullNested.visibleTurnItems);
      const messagePage = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "messages",
        limit: 2,
      });
      assert.deepEqual(
        messagePage.items,
        fullNested.visibleTurnItems
          .filter((row) =>
            ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type),
          )
          .slice(0, 2),
      );
      const degraded = fullNested.visibleTurnItems.find(
        (row) => row.visibility === "inherited" && row.item.type === "assistant_message",
      )!;
      const [stored] = yield* sql<{ payload_json: string }>`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.text', 42)
        WHERE turn_item_id = ${degraded.sourceItemId}
        RETURNING json_set(payload_json, '$.text', ${degraded.item.type === "assistant_message" ? degraded.item.text : ""}) AS payload_json
      `;
      yield* Effect.gen(function* () {
        const healthyItems = fullNested.visibleTurnItems.filter(
          (row) => row.sourceItemId !== degraded.sourceItemId,
        );
        const display = yield* projectionStore.getThreadSnapshot(nestedThreadId);
        assert.deepEqual(
          display.projection.visibleTurnItems,
          healthyItems.map((row, position) => ({ ...row, position })),
        );
        const window = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        });
        assert.isNotEmpty(window.projection.visibleTurnItems);
        assert.isFalse(
          window.projection.visibleTurnItems.some(
            (row) => row.sourceItemId === degraded.sourceItemId,
          ),
        );
        const start = fullNested.visibleTurnItems[degraded.position + 1]!;
        const page = yield* projectionStore.getThreadHistoryPage(
          nestedThreadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: start.sourceThreadId,
            sourceItemId: start.sourceItemId,
            position: start.position,
            inclusive: true,
          }),
        );
        assert.deepEqual(
          page.items.map((row) => [row.sourceItemId, row.position]),
          healthyItems
            .filter((row) => row.position <= start.position)
            .map((row) => [row.sourceItemId, row.position]),
        );
        const strict = yield* projectionStore
          .getThreadRecords(degraded.sourceThreadId, ["turnItems"])
          .pipe(Effect.flip);
        assert.strictEqual(strict._tag, "ProjectionStoreReadError");
      }).pipe(
        Effect.ensuring(
          Effect.orDie(sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${stored!.payload_json} WHERE turn_item_id = ${degraded.sourceItemId}
      `),
        ),
      );

      const emptyMiddleThreadId = ThreadId.make(
        "thread:projection-fork-source-rollback:empty-middle",
      );
      const emptyMiddleRunId = RunId.make("run:projection-fork-source-rollback:empty-middle");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-thread"),
        type: "thread.created",
        threadId: emptyMiddleThreadId,
        occurredAt: now,
        payload: threadFixture({
          id: emptyMiddleThreadId,
          projectId,
          title: "Empty middle fork",
          providerInstanceId,
          modelSelection,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: sourceThreadId, runId: sourceRun2Id },
          createdAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-run"),
        type: "run.updated",
        threadId: emptyMiddleThreadId,
        runId: emptyMiddleRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
        driver,
        occurredAt: now,
        payload: runFixture({
          id: emptyMiddleRunId,
          threadId: emptyMiddleThreadId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:empty-middle"),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      const emptyLeafThreadId = ThreadId.make("thread:projection-fork-source-rollback:empty-leaf");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-leaf-thread"),
        type: "thread.created",
        threadId: emptyLeafThreadId,
        occurredAt: now,
        payload: threadFixture({
          id: emptyLeafThreadId,
          projectId,
          title: "Leaf after empty fork",
          providerInstanceId,
          modelSelection,
          lineage: {
            parentThreadId: emptyMiddleThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: emptyMiddleThreadId,
            runId: emptyMiddleRunId,
          },
          createdAt: now,
        }),
      });
      const emptyMiddleSnapshot = yield* projectionStore.getThreadSnapshotWindow(
        emptyLeafThreadId,
        { rowLimit: 2 },
      );
      assert.deepEqual(
        emptyMiddleSnapshot.projection.visibleTurnItems.map((row) => [
          row.sourceThreadId,
          row.item.type,
        ]),
        [
          [sourceThreadId, "user_message"],
          [sourceThreadId, "assistant_message"],
          [sourceThreadId, "fork"],
          [emptyMiddleThreadId, "fork"],
        ],
      );

      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE run_id IN (${sourceRun1Id}, ${sourceRun2Id})
      `;
      const sentMessage = { sentMessage: "Milestone status" };
      const htmlRender = {
        htmlRender: { attachmentId: "render", title: "Render title", height: 360 },
      };
      const messageTools = [
        { toolName: "vendor.send_to_user", output: sentMessage, status: "completed" },
        { toolName: "mcp__hobotnica__send_to_user", output: sentMessage, status: "completed" },
        { toolName: "hobotnica.html_render", output: {}, status: "completed" },
        { toolName: "send_to_user", output: { sentMessage: "  " }, status: "completed" },
        { toolName: "hobotnica.html_render", output: htmlRender, status: "failed" },
        {
          toolName: "send_to_user",
          output: { ...sentMessage, isError: true },
          status: "completed",
        },
        {
          toolName: "hobotnica.html_render",
          output: { structuredContent: htmlRender },
          status: "completed",
        },
        { toolName: "shell", output: htmlRender, status: "completed" },
      ] as const;
      for (const [index, tool] of messageTools.entries()) {
        const id = TurnItemId.make(`turn-item:message-tool:${index}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:message-tool:${index}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId: sourceRun1Id,
          occurredAt: now,
          payload: {
            id,
            threadId: sourceThreadId,
            runId: sourceRun1Id,
            nodeId: sourceRun1NodeId,
            type: "dynamic_tool",
            ordinal: 103 + index,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ...tool,
            input: {},
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      const messages = { view: "messages", itemTypes: ["dynamic_tool"], limit: 1 } as const;
      for (const threadId of [sourceThreadId, targetThreadId]) {
        const first = yield* projectionStore.getTimelinePage(threadId, messages);
        assert.deepEqual(
          first.items.map((item) => item.sourceItemId),
          ["turn-item:message-tool:1"],
        );
        assert.isTrue(first.hasMore);
        assert.isFalse(first.hasEarlier);
        const onlyExcludedBefore = yield* projectionStore.getTimelinePage(threadId, {
          ...messages,
          afterPosition: first.items[0]!.position - 1,
        });
        assert.isFalse(onlyExcludedBefore.hasEarlier);
        const second = yield* projectionStore.getTimelinePage(threadId, {
          ...messages,
          afterPosition: first.items[0]!.position,
        });
        assert.deepEqual(
          second.items.map((item) => item.sourceItemId),
          ["turn-item:message-tool:6"],
        );
        assert.isTrue(second.hasEarlier);
        assert.isFalse(second.hasMore);
      }

      // Only the next matching tool should be read for lookahead or a pagination flag.
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT 'turn-item:message-tool:extra:' || wanted.value, ${sourceThreadId}, seed.run_id, seed.node_id,
          200 + wanted.value, 'dynamic_tool', 'completed', ${nowIso},
          json_set(seed.payload_json, '$.id', 'turn-item:message-tool:extra:' || wanted.value,
            '$.ordinal', 200 + wanted.value, '$.toolName',
            CASE WHEN wanted.value = 0 THEN 'send_to_user' ELSE 'shell' END)
        FROM json_each(${encodeUnknownJsonString(Array.from({ length: 201 }, (_, i) => i))}) wanted
        CROSS JOIN orchestration_v2_projection_turn_items seed
        WHERE seed.turn_item_id = 'turn-item:message-tool:1'
      `;
      {
        const { statements, tracer } = traceSqlStatements();
        const read = (options: ProjectionStore.ProjectionTimelinePageOptions) =>
          projectionStore.getTimelinePage(sourceThreadId, options).pipe(Effect.withTracer(tracer));
        const first = yield* read(messages);
        const second = yield* read({ ...messages, afterPosition: first.items[0]!.position });
        const back = yield* read({ ...messages, beforePosition: second.items[0]!.position + 1 });
        assert.deepEqual(back.items, second.items);
        assert.isTrue(back.hasEarlier);
        assert.isTrue(back.hasMore);
        const payloadReads = statements.filter(
          (query) =>
            query.includes("SELECT payload_json FROM orchestration_v2_projection_turn_items") &&
            query.includes("WHERE turn_item_id"),
        );
        assert.isAbove(payloadReads.length, 0);
        assert.isBelow(payloadReads.length, 32);
      }

      const sourceThread = (yield* projectionStore.getThreadProjection(sourceThreadId)).thread;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-deleted"),
        type: "thread.deleted",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: { ...sourceThread, deletedAt: now },
      });
      const afterSourceDeleted = yield* projectionStore.getShellSnapshot();
      assert.isUndefined(afterSourceDeleted.threads.find((thread) => thread.id === sourceThreadId));
      for (const forkId of [targetThreadId, nestedThreadId]) {
        const expected = (yield* projectionStore.getThreadProjection(forkId)).visibleTurnItems
          .length;
        assert.equal((yield* projectionStore.getThreadShell(forkId))?.visibleItemCount, expected);
        assert.equal(
          afterSourceDeleted.threads.find((thread) => thread.id === forkId)?.visibleItemCount,
          expected,
        );
      }
    }),
  );

  it.effect("keeps undelivered queued input out of forks taken after a later run", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-fork-held-queue");

      for (const heldStatus of ["queued", "cancelled"] as const) {
        const prefix = `projection-fork-held-queue:${heldStatus}`;
        const sourceThreadId = ThreadId.make(`thread:${prefix}:source`);
        const targetThreadId = ThreadId.make(`thread:${prefix}:target`);
        const heldRunId = RunId.make(`run:${prefix}:held`);
        const heldAttemptId = RunAttemptId.make(`attempt:${prefix}:held`);
        const answeredRunId = RunId.make(`run:${prefix}:answered`);

        const createThread = Effect.fn("test.createForkHeldQueueThread")(function* (
          threadId: ThreadId,
        ) {
          const forkedFrom =
            threadId === sourceThreadId
              ? null
              : { type: "run" as const, threadId: sourceThreadId, runId: answeredRunId };
          yield* projectionStore.apply({
            id: EventId.make(`event:${threadId}:created`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: threadFixture({
              id: threadId,
              projectId,
              title: threadId,
              providerInstanceId,
              modelSelection,
              lineage: {
                parentThreadId: forkedFrom === null ? null : sourceThreadId,
                relationshipToParent: forkedFrom === null ? null : "fork",
                rootThreadId: sourceThreadId,
              },
              forkedFrom,
              createdAt: now,
            }),
          });
        });
        yield* createThread(sourceThreadId);

        const applyRun = (
          runId: RunId,
          ordinal: number,
          status: typeof heldStatus | "completed" | "rolled_back",
        ) =>
          projectionStore.apply({
            id: EventId.make(`event:${runId}:${status}`),
            type: "run.updated",
            threadId: sourceThreadId,
            runId,
            nodeId: NodeId.make(`node:${runId}`),
            driver,
            occurredAt: now,
            payload: runFixture({
              id: runId,
              threadId: sourceThreadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              userMessageId: MessageId.make(`message:${runId}`),
              rootNodeId: NodeId.make(`node:${runId}`),
              activeAttemptId: runId === heldRunId ? heldAttemptId : null,
              status,
              requestedAt: now,
              startedAt: runId === heldRunId ? null : now,
              completedAt: status === "queued" ? null : now,
            }),
          });
        const applyUserItem = (input: {
          readonly threadId: ThreadId;
          readonly runId: RunId | null;
          readonly ordinal: number;
          readonly text: string;
          readonly inputIntent: "turn_start" | "queued_turn";
        }) =>
          projectionStore.apply({
            id: EventId.make(`event:${input.threadId}:item:${input.ordinal}`),
            type: "turn-item.updated",
            threadId: input.threadId,
            ...(input.runId === null ? {} : { runId: input.runId }),
            occurredAt: now,
            payload: turnItemFixture({
              createdBy: "user",
              creationSource: "web",
              id: TurnItemId.make(`turn-item:${input.threadId}:${input.ordinal}`),
              threadId: input.threadId,
              runId: input.runId,
              nodeId: null,
              ordinal: input.ordinal,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId: MessageId.make(`message:${input.threadId}:${input.ordinal}`),
              inputIntent: input.inputIntent,
              text: input.text,
              attachments: [],
            }),
          });

        yield* applyRun(heldRunId, 1, heldStatus);
        yield* projectionStore.apply({
          id: EventId.make(`event:${heldAttemptId}:created`),
          type: "run-attempt.created",
          threadId: sourceThreadId,
          runId: heldRunId,
          nodeId: NodeId.make(`node:${heldRunId}`),
          driver,
          occurredAt: now,
          payload: {
            id: heldAttemptId,
            runId: heldRunId,
            attemptOrdinal: 1,
            rootNodeId: NodeId.make(`node:${heldRunId}`),
            providerInstanceId,
            providerThreadId: ProviderThreadId.make(`provider-thread:${prefix}`),
            providerTurnId: null,
            reason: "initial",
            status: heldStatus === "queued" ? "pending" : "cancelled",
            startedAt: null,
            completedAt: heldStatus === "queued" ? null : now,
          },
        });
        yield* applyRun(answeredRunId, 2, "completed");
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: heldRunId,
          ordinal: 100,
          text: "held",
          inputIntent: "queued_turn",
        });
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: answeredRunId,
          ordinal: 200,
          text: "answered",
          inputIntent: "turn_start",
        });
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: answeredRunId,
          ordinal: 201,
          text: "delivered steer",
          inputIntent: "queued_turn",
        });
        yield* createThread(targetThreadId);
        // Enough local turns for a turn-limited window to count inherited rows in SQL.
        for (let index = 0; index < THREAD_HISTORY_PAGE_POLICY.maxUserTurns; index += 1) {
          yield* applyUserItem({
            threadId: targetThreadId,
            runId: null,
            ordinal: index,
            text: `local ${index}`,
            inputIntent: "turn_start",
          });
        }

        const assertForkHidesHeldInput = Effect.fn("assertForkHidesHeldInput")(function* () {
          const target = yield* projectionStore.getThreadProjection(targetThreadId);
          assert.deepEqual(
            target.visibleTurnItems
              .slice(0, 3)
              .map((row) => (row.item.type === "user_message" ? row.item.text : row.item.type)),
            ["answered", "delivered steer", "fork"],
          );
          const page = yield* projectionStore.getTimelinePage(targetThreadId, {
            view: "activity",
            limit: target.visibleTurnItems.length + 1,
          });
          assert.deepEqual(page.items, target.visibleTurnItems);
          const bounded = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
            rowLimit: target.visibleTurnItems.length + 1,
          });
          assert.deepEqual(bounded.projection.visibleTurnItems, target.visibleTurnItems);
          const shellSnapshot = yield* projectionStore.getShellSnapshot();
          for (const projection of [
            yield* projectionStore.getThreadProjection(sourceThreadId),
            target,
          ]) {
            for (const shell of [
              yield* projectionStore.getThreadShell(projection.thread.id),
              shellSnapshot.threads.find((thread) => thread.id === projection.thread.id),
            ]) {
              assert.equal(shell?.visibleItemCount, projection.visibleTurnItems.length);
            }
          }
          const filledLocalPage = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
            rowLimit: target.visibleTurnItems.length,
            userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          });
          assert.deepEqual(
            filledLocalPage.projection.visibleTurnItems.filter((row) => row.visibility === "local"),
            target.visibleTurnItems.filter((row) => row.visibility === "local"),
          );
        });

        yield* assertForkHidesHeldInput();
        // Forks keep rolled-back source history, but still not undelivered input.
        yield* applyRun(answeredRunId, 2, "rolled_back");
        yield* assertForkHidesHeldInput();
        // Rollback also takes cancelled runs, and overwrites the status that hid their input.
        if (heldStatus === "cancelled") {
          yield* applyRun(heldRunId, 1, "rolled_back");
          yield* assertForkHidesHeldInput();
        }
      }
    }),
  );

  it.effect("hides source turns rewound before the fork from a fork's visible items", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const rewoundAt = DateTime.add(now, { minutes: 1 });
      const forkedAt = DateTime.add(now, { minutes: 2 });
      const prefix = "projection-fork-after-rewind";
      const projectId = ProjectId.make(`project:${prefix}`);
      const sourceThreadId = ThreadId.make(`thread:${prefix}:source`);
      const targetThreadId = ThreadId.make(`thread:${prefix}:target`);
      const sourceProviderThreadId = ProviderThreadId.make(`provider-thread:${prefix}:source`);
      const runIds = [1, 2, 3].map((ordinal) => RunId.make(`run:${prefix}:${ordinal}`));
      const nodeIds = [1, 2, 3].map((ordinal) => NodeId.make(`node:${prefix}:${ordinal}`));
      const threadPayload = (input: {
        readonly id: ThreadId;
        readonly forkedFrom: { type: "run"; threadId: ThreadId; runId: RunId } | null;
        readonly createdAt: DateTime.Utc;
      }) =>
        threadFixture({
          createdBy: "user" as const,
          creationSource: "web" as const,
          id: input.id,
          projectId,
          title: input.id,
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          activeProviderThreadId: sourceProviderThreadId,
          lineage:
            input.forkedFrom === null
              ? { parentThreadId: null, relationshipToParent: null, rootThreadId: sourceThreadId }
              : {
                  parentThreadId: sourceThreadId,
                  relationshipToParent: "fork" as const,
                  rootThreadId: sourceThreadId,
                },
          forkedFrom: input.forkedFrom,
          createdAt: input.createdAt,
        });
      const runPayload = (index: number, status: "completed" | "rolled_back") =>
        runFixture({
          id: runIds[index]!,
          threadId: sourceThreadId,
          ordinal: index + 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make(`message:${prefix}:user:${index + 1}`),
          rootNodeId: nodeIds[index]!,
          status,
          requestedAt: now,
          startedAt: now,
          completedAt: status === "rolled_back" ? rewoundAt : now,
        });

      yield* projectionStore.apply({
        id: EventId.make(`event:${prefix}:source-thread`),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: threadPayload({ id: sourceThreadId, forkedFrom: null, createdAt: now }),
      });
      for (const [index, text] of ["one", "two", "three"].entries()) {
        const runId = runIds[index]!;
        const nodeId = nodeIds[index]!;
        const ordinal = index + 1;
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:run-${ordinal}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: runPayload(index, "completed"),
        });
        for (const [offset, role] of (["user", "assistant"] as const).entries()) {
          const itemBase = {
            id: TurnItemId.make(`turn-item:${prefix}:${role}:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 + offset,
            status: "completed" as const,
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            messageId: MessageId.make(`message:${prefix}:${role}:${ordinal}`),
          };
          yield* projectionStore.apply({
            id: EventId.make(`event:${prefix}:${role}-item-${ordinal}`),
            type: "turn-item.updated",
            threadId: sourceThreadId,
            runId,
            nodeId,
            driver,
            occurredAt: now,
            payload:
              role === "user"
                ? {
                    ...itemBase,
                    createdBy: "user",
                    creationSource: "web",
                    type: "user_message",
                    inputIntent: "turn_start",
                    text: `prompt ${text}`,
                    attachments: [],
                  }
                : {
                    ...itemBase,
                    type: "assistant_message",
                    text: `reply ${text}`,
                    streaming: false,
                  },
          });
        }
        // Edit from here on prompt two rewinds run 2 before prompt three is sent.
        if (ordinal === 2) {
          yield* projectionStore.apply({
            id: EventId.make(`event:${prefix}:run-2-rolled-back`),
            type: "run.updated",
            threadId: sourceThreadId,
            runId,
            nodeId,
            driver,
            occurredAt: rewoundAt,
            payload: runPayload(index, "rolled_back"),
          });
        }
      }

      const forkedFrom = { type: "run" as const, threadId: sourceThreadId, runId: runIds[2]! };
      const forkEvent = {
        id: EventId.make(`event:${prefix}:target-thread`),
        type: "thread.created" as const,
        threadId: targetThreadId,
        occurredAt: forkedAt,
        payload: threadPayload({ id: targetThreadId, forkedFrom, createdAt: now }),
      };
      yield* projectionStore.apply(forkEvent);

      const visibleTexts = (rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
        rows.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        );
      const source = yield* projectionStore.getThreadProjection(sourceThreadId);
      assert.deepEqual(visibleTexts(source.visibleTurnItems), [
        "prompt one",
        "reply one",
        "prompt three",
        "reply three",
      ]);
      const expected = ["prompt one", "reply one", "prompt three", "reply three", "fork"];
      const assertHistory = Effect.fn("test.assertForkHistory")(function* () {
        const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
          projectionStore,
          (yield* projectionStore.getThreadRecords(targetThreadId, [])).thread,
        );
        assert.deepEqual(
          visibleTexts(handoff.flatMap((item) => ("unread" in item ? [] : [{ item }]))),
          expected.slice(0, -1),
        );
        const target = yield* projectionStore.getThreadProjection(targetThreadId);
        assert.deepEqual(visibleTexts(target.visibleTurnItems), expected);
        const page = yield* projectionStore.getTimelinePage(targetThreadId, {
          view: "activity",
          limit: 10,
        });
        assert.deepEqual(visibleTexts(page.items), expected);
        const window = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
          rowLimit: 10,
        });
        assert.deepEqual(visibleTexts(window.projection.visibleTurnItems), expected);
        assert.equal(
          (yield* projectionStore.getThreadShell(targetThreadId))?.visibleItemCount,
          expected.length,
        );
      });
      yield* assertHistory();
      for (const index of [2, 0]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:later-rewind-${index}`),
          type: "run.updated",
          threadId: sourceThreadId,
          runId: runIds[index]!,
          nodeId: nodeIds[index]!,
          driver,
          occurredAt: forkedAt,
          payload: { ...runPayload(index, "rolled_back"), completedAt: now },
        });
        yield* projectionStore.apply(forkEvent);
        yield* assertHistory();
      }
    }),
  );
});
