import { assert, it, vi } from "@effect/vitest";
import {
  EventId,
  ContextTransferId,
  MessageId,
  OrchestrationV2DomainEventJson,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  OrchestrationV2ThreadProjection,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import type {
  WireOrchestrationV2DomainEvent,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  decodeDelegatedTaskLifecycle,
  isDelegatedTaskLifecyclePaused,
} from "@hobotnica/shared/delegatedTaskLifecycle";
import { applyOrchestrationV2ProjectionEvent } from "../../../../apps/cockpit/src/state/orchestrationV2Projection.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as EventSink from "./EventSink.ts";
import * as EventSinkTestkit from "./EventSink.testkit.ts";
import { rootTurnRunning } from "./ProviderTurnStartService.testkit.ts";
import { encodeThreadHistoryCursor, THREAD_HISTORY_PAGE_POLICY } from "./threadHistoryPaging.ts";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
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
  traceSqlStatements,
  addRolledBackRecoveryCandidate,
  recordsAt,
  recordsThreadCreated,
  assertReadsThroughMessageOrdinalIndex,
} from "./ProjectionStore.testkit.ts";

it.effect("decodes and replays persisted v1_import thread history metadata", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:legacy-import-replay");
    const created = testEvents.threadCreated({
      id: "event:legacy-import-replay",
      occurredAt: now,
      payload: threadFixture({
        id: threadId,
        projectId: ProjectId.make("project:legacy-import-replay"),
        title: "Imported thread",
        providerInstanceId,
        modelSelection,
        createdAt: now,
      }),
    });
    yield* events.append({ events: [created] });
    yield* store.apply(created);

    yield* sql`UPDATE orchestration_events
      SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
      WHERE event_id = ${created.id}`;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
      WHERE thread_id = ${threadId}`;
    const { thread } = yield* store.getThreadRecords(threadId, []);
    assert.deepEqual(thread, { ...created.payload, historyOrigin: "v1_import" });

    const [recorded] = yield* events.read({ threadId }).pipe(Stream.runCollect);
    assert.isDefined(recorded);
    assert.deepEqual(recorded.event, { ...created, payload: thread });
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
    yield* store.apply(recorded.event);
    assert.deepEqual((yield* store.getThreadRecords(threadId, [])).thread, thread);
  }).pipe(Effect.provide(EventStoreTestkit.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("A10 SQL task reads follow lifecycle, parent status, and window membership", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:lifecycle-window");
    yield* store.apply(recordsThreadCreated(threadId));
    const cohortParentNodeId = NodeId.make("node:lifecycle-window:cohort");
    const runs = {
      ended: RunId.make("run:lifecycle-window:ended"),
      live: RunId.make("run:lifecycle-window:live"),
      cohort: RunId.make("run:lifecycle-window:cohort"),
    };
    for (const [index, [name, id]] of Object.entries(runs).entries()) {
      yield* store.apply(
        testEvents.runCreated({
          id: `event:${id}`,
          occurredAt: now,
          payload: runFixture({
            id,
            threadId,
            ordinal: index + 1,
            status: name === "live" ? "running" : "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: name === "live" ? null : now,
            modelSelection,
            userMessageId: MessageId.make(`message:${id}`),
          }),
        }),
      );
    }
    yield* store.apply(
      testEvents.turnItemUpdated({
        id: "event:lifecycle-window:cohort-item",
        occurredAt: now,
        payload: turnItemFixture({
          type: "system_notice",
          id: TurnItemId.make("item:lifecycle-window:cohort"),
          threadId,
          runId: runs.cohort,
          nodeId: cohortParentNodeId,
          ordinal: 1,
          status: "completed",
          message: "In the window",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        }),
      }),
    );
    const cases = [
      ["ended-handed", runs.ended, null, "completed", "delivered"],
      ["ended-disposed", runs.ended, null, "cancelled", "disposed"],
      ["ended-owed", runs.ended, null, "completed", "claimed"],
      ["ended-unset", runs.ended, null, "interrupted", undefined],
      ["live-handed", runs.live, null, "completed", "acknowledged"],
      ["cohort-run", runs.cohort, null, "completed", "delivered"],
      ["cohort-node", runs.ended, cohortParentNodeId, "completed", "delivered"],
      ["held-follow-up", runs.ended, null, "idle", undefined],
      ["outside-running", runs.ended, null, "running", undefined],
    ] as const;
    const tasks = cases.map(([name, runId, parentNodeId, status, delivery]) =>
      subagentFixture({
        id: NodeId.make(`task:lifecycle-window:${name}`),
        threadId,
        runId,
        parentNodeId: parentNodeId ?? NodeId.make(`node:lifecycle-window:${name}`),
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        prompt: name,
        status,
        ...(status === "idle"
          ? { childThreadId: ThreadId.make("thread:lifecycle-window:child") }
          : {}),
        completedAt: status === "idle" || status === "running" ? null : now,
        updatedAt: now,
        ...(delivery === undefined
          ? {}
          : { completionDelivery: { state: delivery, observedByRunId: null } }),
      }),
    );
    const heldFollowUp = tasks.find(({ prompt }) => prompt === "held-follow-up")!;
    const heldParentNodeId = heldFollowUp.parentNodeId;
    yield* store.apply(
      testEvents.nodeUpdated({
        id: "event:lifecycle-window:held-parent",
        occurredAt: now,
        payload: {
          id: heldParentNodeId,
          threadId,
          runId: runs.ended,
          rootNodeId: heldParentNodeId,
          parentNodeId: null,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      }),
    );
    for (const task of tasks) {
      yield* store.apply(
        testEvents.subagentUpdated({ id: `event:${task.id}`, occurredAt: now, payload: task }),
      );
    }

    const names = (rows: ReadonlyArray<(typeof tasks)[number]>) =>
      rows.map(({ prompt }) => prompt).toSorted();
    const visibleTasks = tasks.filter((task) => {
      const lifecycle = decodeDelegatedTaskLifecycle(task);
      return (
        lifecycle._tag !== "Settled" ||
        (lifecycle.delivery._tag !== "Handed" && lifecycle.delivery._tag !== "Disposed") ||
        task.runId === runs.live
      );
    });
    assert.deepEqual(
      names(
        (yield* store.getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true }))
          .subagents,
      ),
      names(visibleTasks),
    );
    const windowTasks = tasks.filter((task) => {
      const lifecycle = decodeDelegatedTaskLifecycle(task);
      return (
        lifecycle._tag === "Active" ||
        isDelegatedTaskLifecyclePaused(lifecycle) ||
        task.runId === runs.cohort ||
        task.parentNodeId === cohortParentNodeId
      );
    });
    const { projection } = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
    assert.deepEqual(names(projection.subagents), names(windowTasks));
    assert.include(
      projection.nodes.map(({ id }) => id),
      heldParentNodeId,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "turn-limit pause",
  "timeout pause",
  "paused cancellation",
  "historical pause",
  "native pause",
  "different source run",
] as const)("A10, I11 and L12 hold for a %s", (scenario) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const timeouts = yield* store.taskTimeouts;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:lifecycle-timeout:parent");
    const childThreadId = ThreadId.make("thread:lifecycle-timeout:child");
    const parentRunId = RunId.make("run:lifecycle-timeout:parent");
    const childRunId = RunId.make("run:lifecycle-timeout:child");
    const otherRunId = RunId.make("run:lifecycle-timeout:other");
    const taskId = NodeId.make("task:lifecycle-timeout");
    const task = subagentFixture({
      id: taskId,
      threadId,
      runId: parentRunId,
      parentNodeId: NodeId.make("node:lifecycle-timeout:parent"),
      childThreadId,
      origin: scenario === "native pause" ? "provider_native" : "app_owned",
      createdBy: "agent",
      driver,
      providerInstanceId,
      prompt: "Review the change",
      status: "idle",
      executionTimeoutMs: 1_000,
      updatedAt: now,
    });
    const attempt: OrchestrationV2RunAttempt = {
      id: RunAttemptId.make("attempt:lifecycle-timeout"),
      runId: childRunId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("node:lifecycle-timeout:child"),
      providerInstanceId,
      providerThreadId: ProviderThreadId.make("provider-thread:lifecycle-timeout"),
      providerTurnId: null,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    };
    const childRun = runFixture({
      id: childRunId,
      threadId: childThreadId,
      ordinal: 2,
      rootNodeId: attempt.rootNodeId,
      activeAttemptId: attempt.id,
      providerThreadId: attempt.providerThreadId,
      delegatedTaskId: taskId,
      modelSelection,
      userMessageId: MessageId.make("message:lifecycle-timeout:child"),
      status: "running",
      requestedAt: now,
      startedAt: now,
    });
    yield* sink.write({
      events: [
        recordsThreadCreated(threadId),
        testEvents.threadCreated({
          id: "event:lifecycle-timeout:child",
          occurredAt: now,
          payload: threadFixture({
            id: childThreadId,
            projectId: ProjectId.make("project:records"),
            modelSelection,
            title: "Child",
            lineage: {
              parentThreadId: threadId,
              rootThreadId: threadId,
              relationshipToParent: "subagent",
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: now,
          }),
        }),
        testEvents.runCreated({
          id: "event:lifecycle-timeout:parent-run",
          occurredAt: now,
          payload: runFixture({
            id: parentRunId,
            threadId,
            modelSelection,
            userMessageId: MessageId.make("message:lifecycle-timeout:parent"),
            status: "running",
            requestedAt: now,
            startedAt: now,
          }),
        }),
        testEvents.runCreated({
          id: "event:lifecycle-timeout:other-run",
          occurredAt: now,
          payload: runFixture({
            id: otherRunId,
            threadId: childThreadId,
            modelSelection,
            userMessageId: MessageId.make("message:lifecycle-timeout:other"),
            status: "cancelled",
            requestedAt: now,
            completedAt: now,
          }),
        }),
        testEvents.runCreated({
          id: "event:lifecycle-timeout:source-run",
          occurredAt: now,
          payload: childRun,
        }),
        {
          type: "run-attempt.created",
          id: EventId.make("event:lifecycle-timeout:attempt"),
          threadId: childThreadId,
          runId: childRunId,
          occurredAt: now,
          payload: attempt,
        },
        testEvents.subagentUpdated({
          id: "event:lifecycle-timeout:idle",
          occurredAt: now,
          payload: task,
        }),
        rootTurnRunning(childThreadId, attempt, childRun.ordinal, now),
      ],
    });
    const readTimeout = sql`
      SELECT attempt_id, claimed_attempt_id, claimed_at, timeout_at, remaining_ms
      FROM orchestration_v2_projection_task_timeouts WHERE task_id = ${taskId}
    `;
    const appOwned = task.origin === "app_owned";
    const initialDeadline = DateTime.toEpochMillis(now) + 1_000;
    const armed = {
      attempt_id: attempt.id,
      claimed_attempt_id: null,
      claimed_at: null,
      timeout_at: initialDeadline,
      remaining_ms: 1_000,
    };
    assert.deepEqual(yield* readTimeout, appOwned ? [armed] : []);

    const timeoutPause = scenario === "timeout pause";
    yield* TestClock.adjust(timeoutPause ? 1_000 : 250);
    const at = yield* DateTime.now;
    if (timeoutPause) {
      assert.isTrue(
        yield* timeouts.claim(
          {
            task_id: taskId,
            parent_thread_id: threadId,
            child_thread_id: childThreadId,
            child_run_id: childRunId,
            attempt_id: attempt.id,
          },
          at,
        ),
      );
      assert.deepEqual(yield* readTimeout, [
        {
          ...armed,
          claimed_attempt_id: attempt.id,
          claimed_at: DateTime.formatIso(at),
          timeout_at: null,
          remaining_ms: 0,
        },
      ]);
    }
    const historical = scenario === "historical pause";
    const cancelling = scenario === "paused cancellation";
    const differentSource = scenario === "different source run";
    const updated = subagentFixture({
      ...task,
      status: historical ? "running" : "waiting",
      ...(historical ? {} : { workState: "paused" }),
      ...(cancelling
        ? {
            cancelledRunId: childRunId,
            completionDelivery: { state: "disposed", observedByRunId: null },
          }
        : {}),
      pause: {
        reason: timeoutPause ? "execution_timeout" : "turn_limit",
        sourceRunId: differentSource ? otherRunId : childRunId,
        occurrenceRunId: differentSource ? childRunId : otherRunId,
        partialSummary: "Partial work",
        requiredNativeSessionId: null,
        canContinueInSession: false,
        remainingContinuations: 0,
      },
      updatedAt: at,
    });
    yield* sink.write({
      events: [
        {
          type: historical || cancelling ? "subagent.updated" : "delegated_task.paused",
          id: EventId.make("event:lifecycle-timeout:pause"),
          threadId,
          occurredAt: at,
          payload: updated,
        },
      ],
    });
    const lifecycle = decodeDelegatedTaskLifecycle(updated);
    assert.equal(lifecycle._tag, historical ? "Active" : cancelling ? "Cancelling" : "Paused");
    const paused = isDelegatedTaskLifecyclePaused(lifecycle);
    assert.deepEqual(
      yield* sql`SELECT status = 'paused' AS paused FROM orchestration_v2_projection_subagents
        WHERE subagent_id = ${taskId}`,
      [{ paused: Number(paused) }],
    );
    assert.deepEqual(
      yield* store.getRecoveryThreadIds("subagent-results"),
      appOwned && paused ? [childThreadId] : [],
    );
    const { runLedger } = yield* store.getThreadRecords(childThreadId, ["runLedger"]);
    assert.equal(runLedger?.runs, 1);
    assert.equal(
      runLedger?.pausedCount,
      Number(appOwned && paused && updated.pause?.sourceRunId === childRunId),
    );
    assert.deepEqual(
      yield* sql`SELECT blocker_kind, blocker_id, source_thread_id
        FROM orchestration_v2_projection_task_timeout_blockers WHERE timed_task_id = ${taskId}`,
      appOwned && paused
        ? [{ blocker_kind: "paused_task", blocker_id: taskId, source_thread_id: childThreadId }]
        : [],
    );
    assert.deepEqual(
      yield* readTimeout,
      !appOwned
        ? []
        : !paused
          ? [armed]
          : [
              {
                attempt_id: null,
                claimed_attempt_id: null,
                claimed_at: null,
                timeout_at: null,
                remaining_ms: timeoutPause ? 0 : 750,
              },
            ],
    );
  }).pipe(
    Effect.provide(
      EventSinkTestkit.layer.pipe(
        Layer.provideMerge(EventStoreTestkit.layer),
        Layer.provideMerge(layerTest),
      ),
    ),
  ),
);

it.effect("settles a rewound delegate with an open parent and omits the disposed task", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parentId = yield* addRolledBackRecoveryCandidate("rewound-delegate-parent");
    const childId = yield* addRolledBackRecoveryCandidate("rewound-delegate-child");
    const parent = yield* store.getThreadProjection(parentId);
    const child = yield* store.getThread(childId);
    const now = child.updatedAt;
    yield* store.apply({
      id: EventId.make("event:rewound-delegate:child"),
      type: "thread.metadata-updated",
      threadId: childId,
      occurredAt: now,
      payload: {
        ...child,
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "subagent",
          rootThreadId: parentId,
        },
      },
    });
    const id = NodeId.make("node:rewound-delegate");
    yield* store.apply({
      id: EventId.make("event:rewound-delegate:task"),
      type: "subagent.updated",
      threadId: parentId,
      nodeId: id,
      occurredAt: now,
      payload: subagentFixture({
        id,
        threadId: parentId,
        runId: parent.runs[0]!.id,
        parentNodeId: parent.runs[0]!.rootNodeId!,
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        childThreadId: childId,
        prompt: "Check the changes",
        title: "Rewound delegate",
        status: "rolled_back",
        completionDelivery: { state: "disposed", observedByRunId: null },
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      }),
    });
    assert.lengthOf(yield* store.getSettlementCandidates(childId), 1);
    assert.deepEqual(
      (yield* store.getThreadRecords(parentId, ["subagents"], { omitSettledSubagents: true }))
        .subagents,
      [],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("routes full projection reads to readers and retains uncommitted writer state", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentId = yield* addRolledBackRecoveryCandidate("reader-routing");
    const parent = yield* store.getThreadProjection(parentId);
    const threadId = ThreadId.make("thread:reader-routing:fork");
    yield* store.apply({
      id: EventId.make("event:reader-routing:fork"),
      type: "thread.created",
      threadId,
      occurredAt: parent.thread.createdAt,
      payload: {
        ...parent.thread,
        id: threadId,
        forkedFrom: { type: "run", threadId: parentId, runId: parent.runs[0]!.id },
      },
    });
    // Historical forks use the timestamp fallback even when their source run is now rolled back.
    yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = NULL WHERE thread_id = ${threadId}`;
    const messageId = MessageId.make("message:reader-routing");
    yield* store.apply({
      id: EventId.make("event:reader-routing:message"),
      type: "message.updated",
      threadId,
      occurredAt: parent.thread.createdAt,
      payload: messageFixture({
        id: messageId,
        threadId,
        text: "Committed message",
        createdAt: parent.thread.createdAt,
      }),
    });
    const { queries, trace } = traceSqlRouting();
    yield* store.getShellSnapshot({ threadIds: [threadId] }).pipe(trace);
    const projection = yield* store.getThreadProjection(threadId).pipe(trace);
    assert.equal(projection.thread.id, threadId);
    assert.deepEqual(
      projection.visibleTurnItems
        .filter((row) => row.visibility === "inherited")
        .map((row) => row.sourceItemId),
      parent.turnItems.map((item) => item.id),
    );
    assert.equal(
      (yield* store.getMessagesById(threadId, [messageId]).pipe(trace)).get(messageId)?.text,
      "Committed message",
    );
    assert.isAbove(queries.length, 1);
    assert.deepEqual([...new Set(queries.map((row) => row.connection))], ["reader"]);
    const commitRequested = yield* Deferred.make<void>();
    const writer = yield* Deferred.await(commitRequested).pipe(
      Effect.andThen(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.title', 'Committed title')
          WHERE thread_id = ${threadId}
        `;
            yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = json_set(payload_json, '$.title', 'Committed command')
          WHERE thread_id = ${parentId}
        `;
          }),
        ),
      ),
      Effect.forkChild,
    );
    let commitInjected = false;
    const duringCommit = yield* store.getThreadProjection(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const [query] = statement.compile();
        if (!commitInjected && query.includes("FROM orchestration_v2_projection_turn_items")) {
          commitInjected = true;
          return Deferred.succeed(commitRequested, undefined).pipe(
            Effect.andThen(Fiber.join(writer).pipe(Effect.orDie)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      }),
    );
    assert.isTrue(commitInjected);
    assert.deepEqual(duringCommit, projection);
    const afterCommit = yield* store.getThreadProjection(threadId);
    assert.equal(afterCommit.thread.title, "Committed title");
    assert.equal(
      afterCommit.visibleTurnItems.find((row) => row.visibility === "inherited")?.item.title,
      "Committed command",
    );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.title', 'Uncommitted title')
        WHERE thread_id = ${threadId}
      `;
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(payload_json, '$.text', 'Uncommitted message')
          WHERE message_id = ${messageId}
        `;
        assert.equal(
          (yield* store.getMessagesById(threadId, [messageId])).get(messageId)?.text,
          "Uncommitted message",
        );
        assert.equal((yield* store.getThreadShell(threadId))?.title, "Uncommitted title");
        assert.equal(
          (yield* store.getThreadProjection(threadId)).thread.title,
          "Uncommitted title",
        );
      }),
    );
  }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(layerReaderDatabase)))),
);

it.effect("record reads restrict provider histories to delivery identities", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delivery-identities");
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (const suffix of ["selected", "history"]) {
      const id = ProviderThreadId.make(`provider-thread:${suffix}`);
      yield* store.apply({
        id: EventId.make(`event:delivery-identities:${suffix}`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id,
          appThreadId: threadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          status: "active",
          firstRunOrdinal: 1,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    for (const [suffix, attempt] of [
      ["selected", "current"],
      ["history", "old"],
      ["runless", null],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:delivery-turn:${suffix}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(`turn:${suffix}`),
          providerThreadId: ProviderThreadId.make("provider-thread:selected"),
          nodeId: NodeId.make("node:delivery"),
          runAttemptId: attempt === null ? null : RunAttemptId.make(attempt),
          nativeTurnRef: null,
          ordinal: suffix === "selected" ? 1 : suffix === "history" ? 2 : 3,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
    }
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [RunAttemptId.make("current")],
      })).providerTurns.map((turn) => turn.id),
      ["turn:selected"],
    );
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [],
      })).providerTurns,
      [],
    );
    const selected = yield* store.getThreadRecords(threadId, ["providerThreads"], {
      providerThreadIds: [ProviderThreadId.make("provider-thread:selected")],
    });
    assert.deepEqual(
      selected.providerThreads.map((row) => row.id),
      ["provider-thread:selected"],
    );
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: [],
      })).providerThreads,
      [],
    );
    const ownerNodeId = NodeId.make("node:delivery-identities:owner");
    yield* store.apply({
      id: EventId.make("event:delivery-identities:owner-node"),
      type: "node.updated",
      threadId,
      runId: RunId.make("run:delivery-identities:rolled-back"),
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: RunId.make("run:delivery-identities:rolled-back"),
        rootNodeId: NodeId.make("node:delivery-identities:rolled-back"),
        parentNodeId: NodeId.make("node:delivery-identities:rolled-back"),
        kind: "subagent",
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    });
    yield* store.apply({
      id: EventId.make("event:delivery-identities:owned"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:owned"),
        appThreadId: ThreadId.make("thread:delivery-identities:child"),
        driver,
        providerInstanceId,
        providerSessionId: null,
        ownerNodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        status: "idle",
        firstRunOrdinal: 2,
        createdAt: now,
        updatedAt: now,
      },
    });
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads.map(
        (row) => row.id,
      ),
      ["provider-thread:history", "provider-thread:selected", "provider-thread:owned"],
    );
    // Unselected history must not be decoded, even if its payload is unreadable.
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
      WHERE provider_thread_id = 'provider-thread:history'`;
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: [ProviderThreadId.make("provider-thread:selected")],
      })).providerThreads,
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("seeks the earliest branch at every hop of a named run's restart chain", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBackRecoveryCandidate("restart-chain");
    const now = yield* DateTime.now;
    const id = (ordinal: number) => RunId.make(`run:restart-chain:${ordinal}`);
    for (const [ordinal, source] of [
      [2, null],
      [3, 2],
      [4, 2],
      [5, 3],
    ] as const) {
      yield* store.apply({
        type: "run.created",
        id: EventId.make(`event:restart-chain:${ordinal}`),
        threadId,
        occurredAt: now,
        payload: runFixture({
          id: id(ordinal),
          threadId,
          ordinal,
          modelSelection,
          userMessageId: MessageId.make(`message:restart-chain:${ordinal}`),
          status: "completed",
          requestedAt: now,
          completedAt: now,
          ...(source === null ? {} : { restartContinuationOfRunId: id(source) }),
        }),
      });
    }
    const { statements, tracer } = traceSqlStatements();
    const { runs } = yield* store
      .getThreadRecords(threadId, ["runs"], {
        runIds: [id(2)],
        includeRestartContinuations: true,
      })
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      runs.map((run) => run.ordinal),
      [2, 3, 5],
    );
    const query = statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_runs"),
    );
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
      .map(({ detail }) => detail)
      .join("\n");
    assert.match(plan, /^SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/);
    assert.include(
      plan,
      "orchestration_v2_projection_runs_restart_continuation_idx (thread_id=? AND <expr>=?)",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("idle compaction filters keep the latest run, live work and the newest usage", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Its rolled-back run 1 still has a running item, which background work must ignore.
    const threadId = yield* addRolledBackRecoveryCandidate("idle-compaction");
    const now = yield* DateTime.now;
    const minutes = (count: number) => DateTime.add(now, { minutes: count });
    const selected = ProviderThreadId.make("provider-thread:idle-selected");
    const nodeId = NodeId.make("node:idle-compaction");
    for (const [ordinal, status] of [
      [2, "completed"],
      [3, "completed"],
      [4, "failed"],
      // A removed or steered queued message.
      [5, "cancelled"],
    ] as const) {
      const runId = RunId.make(`run:idle-compaction:${ordinal}`);
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:run-${ordinal}`),
        type: "run.created",
        threadId,
        runId,
        nodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: selected,
          userMessageId: MessageId.make(`message:idle-compaction:${ordinal}`),
          rootNodeId: nodeId,
          status,
          requestedAt: now,
          startedAt: status === "cancelled" ? null : now,
          completedAt: now,
        }),
      });
    }
    for (const [id, providerThreadId, ordinal, usageAt] of [
      ["turn:idle-old", selected, 1, minutes(1)],
      ["turn:idle-newest", selected, 2, minutes(3)],
      ["turn:idle-later-ordinal", selected, 3, minutes(2)],
      ["turn:idle-no-usage", selected, 4, null],
      [
        "turn:idle-other-thread",
        ProviderThreadId.make("provider-thread:idle-other"),
        1,
        minutes(9),
      ],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(id),
          providerThreadId,
          nodeId,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
          ...(usageAt === null
            ? {}
            : { tokenUsage: { usedTokens: 150_000, updatedAt: DateTime.formatIso(usageAt) } }),
        },
      });
    }
    for (const status of ["pending", "resolved"] as const) {
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:request-${status}`),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`request:idle-compaction:${status}`),
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status,
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: status === "pending" ? null : now,
        },
      });
    }
    for (const status of ["pending", "consumed"] as const) {
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:transfer-${status}`),
        type: "context-transfer.created",
        threadId,
        occurredAt: now,
        payload: {
          id: ContextTransferId.make(`transfer:idle-compaction:${status}`),
          type: "merge_back",
          sourceThreadId: ThreadId.make("thread:idle-compaction:side"),
          targetThreadId: threadId,
          sourcePoint: { threadId: ThreadId.make("thread:idle-compaction:side") },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status,
          resolution: null,
          createdBy: "user",
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: status === "pending" ? null : now,
        },
      });
    }

    const records = yield* store.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "runtimeRequests", "contextTransfers"],
      {
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
        includeLatestRun: true,
        providerTurnThreadIds: [selected],
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
    );
    // The failed latest run stays, so a completed earlier run is not mistaken for the latest,
    // and a cancelled queued run never counts as the latest.
    assert.deepEqual(
      records.runs.map((run) => run.id),
      ["run:idle-compaction:rolled-back", "run:idle-compaction:4"],
    );
    const { statements, tracer } = traceSqlStatements();
    const statusOnly = yield* store
      .getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
      })
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      statusOnly.runs.map((run) => run.id),
      ["run:idle-compaction:rolled-back"],
    );
    const runQuery = statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_runs"),
    );
    assert.isDefined(runQuery);
    const sql = yield* SqlClient.SqlClient;
    // Read only the matching runs, not every run in ordinal order.
    const runPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${runQuery}`,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.notInclude(runPlan, "orchestration_v2_projection_runs_thread_ordinal_idx");
    assert.match(runPlan, /SEARCH orchestration_v2_projection_runs USING INDEX \w*status\w*/);
    // The newest runs by ordinal, whatever their status, or the run that ended last, plus older runs
    // the statuses match.
    for (const [filter, expected] of [
      [{ latestRunLimit: 2 }, [4, 5]],
      [{ latestRunLimit: 2, runStatuses: ["rolled_back"] as const }, [1, 4, 5]],
      [{ includeLatestExecutedRun: true, runStatuses: ["rolled_back"] as const }, [1, 4]],
    ] as const) {
      const traced = traceSqlStatements();
      const recent = yield* store
        .getThreadRecords(threadId, ["runs"], filter)
        .pipe(Effect.withTracer(traced.tracer));
      assert.deepEqual(
        recent.runs.map((run) => run.ordinal),
        [...expected],
      );
      const recentQuery = traced.statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_runs"),
      );
      assert.isDefined(recentQuery);
      // Fetches the chosen runs by key instead of walking every run of the thread.
      assert.match(
        (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${recentQuery}`))
          .map((row) => row.detail)
          .join("\n"),
        /^SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/,
      );
    }
    // An id filter reads by primary key, not every row of the thread.
    const byId = traceSqlStatements();
    const found = yield* store
      .getThreadRecords(
        threadId,
        ["runs", "nodes", "subagents", "messages", "attempts", "providerTurns"],
        {
          runIds: [RunId.make("run:idle-compaction:4")],
          nodeIds: [nodeId],
          subagentIds: [nodeId],
          messageIds: [MessageId.make("message:idle-compaction:4")],
          attemptIds: [RunAttemptId.make("attempt:idle-compaction")],
          providerTurnIds: [ProviderTurnId.make("turn:idle-old")],
        },
      )
      .pipe(Effect.withTracer(byId.tracer));
    assert.deepEqual(
      found.runs.map((run) => run.id),
      ["run:idle-compaction:4"],
    );
    assert.deepEqual(
      found.providerTurns.map((turn) => turn.id),
      ["turn:idle-old"],
    );
    // A task's turn item and a child thread's tasks are found through their own indexes.
    yield* store
      .getThreadRecords(threadId, ["subagents", "turnItems"], {
        subagentChildThreadIds: [threadId],
        turnItemNodeIds: [nodeId],
      })
      .pipe(Effect.withTracer(byId.tracer));
    for (const [table, index] of [
      ...["runs", "nodes", "subagents", "messages", "run_attempts", "provider_turns"].map(
        (name) => [name, `sqlite_autoindex_orchestration_v2_projection_${name}_1`] as const,
      ),
      ["subagents", "orchestration_v2_projection_subagents_child_thread_idx"],
      ["turn_items", "orchestration_v2_projection_turn_items_node_ordinal_idx"],
    ] as const) {
      const plans = yield* Effect.forEach(
        byId.statements.filter((statement) =>
          statement.includes(`FROM orchestration_v2_projection_${table}`),
        ),
        (query) => sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`),
      );
      assert.isTrue(
        plans.some((plan) => plan.some((row) => row.detail.includes(`USING INDEX ${index}`))),
        `${table} is not read through ${index}`,
      );
    }
    // The filters every command reads with seek the rows they keep, not every row of the thread.
    const command = traceSqlStatements();
    yield* store
      .getThreadRecords(threadId, ["nodes", "subagents", "turnItems", "contextTransfers"], {
        turnItemTypes: ["user_message", "error"],
        omitSettledLeafNodes: true,
        omitSettledSubagents: true,
        contextTransferStatuses: ["pending"],
      })
      .pipe(Effect.withTracer(command.tracer));
    for (const [table, seeks] of [
      ["turn_items", ["turn_items_thread_type_idx (thread_id=? AND type=?)"]],
      ["nodes", ["nodes_settled_leaf_idx (thread_id=? AND <expr>=?)"]],
      ["subagents", ["USING COVERING INDEX orchestration_v2_projection_subagents_settled_idx"]],
      [
        "context_transfers",
        [
          "source_thread_status_idx (source_thread_id=? AND status=?)",
          "target_thread_idx (target_thread_id=? AND status=?)",
        ],
      ],
    ] as const) {
      const query = command.statements.find((statement) =>
        statement.includes(`FROM orchestration_v2_projection_${table}`),
      );
      assert.isDefined(query);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
        .map((row) => row.detail)
        .join("\n");
      for (const seek of seeks) assert.include(plan, seek);
    }
    // Live items found by status alone: sorted by ordinal, SQLite would fetch every row of the thread.
    const live = traceSqlStatements();
    const liveItems = yield* store
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(Effect.withTracer(live.tracer));
    assert.deepEqual(
      liveItems.turnItems.map((item) => item.id),
      ["item:idle-compaction:rolled-back"],
    );
    const liveQuery = live.statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_turn_items"),
    );
    assert.isDefined(liveQuery);
    assert.include(
      (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${liveQuery}`))
        .map((row) => row.detail)
        .join("\n"),
      "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_type_idx",
    );
    assert.deepEqual(
      records.providerTurns.map((turn) => turn.id),
      ["turn:idle-newest"],
    );
    assert.deepEqual(
      records.runtimeRequests.map((request) => request.id),
      ["request:idle-compaction:pending"],
    );
    assert.deepEqual(
      records.contextTransfers.map((transfer) => transfer.id),
      ["transfer:idle-compaction:pending"],
    );
    const empty = yield* store.getThreadRecords(threadId, ["runs", "providerTurns"], {
      runStatuses: [],
      providerTurnThreadIds: [],
      latestProviderTurnUsageOnly: true,
    });
    assert.deepEqual([empty.runs, empty.providerTurns], [[], []]);
  }).pipe(Effect.provide(layerTest)),
);

// One thread holds every way a run can still matter after a compaction. A run is requested at
// its ordinal in minutes and ends 30 seconds later, unless the table says otherwise.
it.effect("a compacted thread reads every run, but records and prompts only for recent ones", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("compacted");
    const created = yield* DateTime.now;
    const at = (minutes: number) => DateTime.add(created, { minutes });
    const runId = (ordinal: number) => RunId.make(`run:compacted:${ordinal}`);
    const rootNodeId = (ordinal: number) => NodeId.make(`node:compacted:${ordinal}`);
    const attemptId = (ordinal: number) => RunAttemptId.make(`attempt:compacted:${ordinal}`);
    const providerThreadId = ProviderThreadId.make("provider-thread:compacted");
    const messageId = (ordinal: number) => MessageId.make(`message:compacted:${ordinal}`);
    const item = (
      ordinal: number,
      itemOrdinal: number,
      status: "completed" | "failed" | "running",
    ) => ({
      threadId,
      runId: runId(ordinal),
      nodeId: rootNodeId(ordinal),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: itemOrdinal,
      status,
      title: null,
      startedAt: at(ordinal),
      completedAt: status === "running" ? null : at(ordinal),
      updatedAt: at(ordinal),
    });
    const compaction = (ordinal: number, status: "completed" | "failed" | "running") =>
      store.apply({
        id: EventId.make(`event:compacted:compaction-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: rootNodeId(ordinal),
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...item(ordinal, ordinal * 10 + 1, status),
          id: TurnItemId.make(`item:compacted:compaction-${ordinal}`),
          type: "compaction",
          driver,
        },
      });
    for (const [ordinal, status, endedAt, fresh] of [
      [2, "queued", null],
      // A fresh-context run starts its own conversation, so its prompt is read for the schedule check.
      [3, "completed", undefined, true],
      // A held queue ran this old run after the compactions.
      [4, "completed", at(11.5)],
      [5, "completed"],
      [6, "completed"],
      [7, "completed"],
      [8, "completed"],
      [9, "completed"],
      [10, "completed"],
      [11, "completed"],
      [12, "completed"],
      [13, "rolled_back"],
      [14, "completed"],
      [15, "running", null],
    ] as const) {
      const text = `Prompt ${ordinal}`;
      const authored = { createdBy: "user", creationSource: "web" } as const;
      const nodeId = rootNodeId(ordinal);
      const ended = endedAt === undefined ? at(ordinal + 0.5) : endedAt;
      yield* store.apply({
        id: EventId.make(`event:compacted:run-${ordinal}`),
        type: "run.created",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        providerInstanceId,
        occurredAt: at(ordinal),
        payload: {
          id: runId(ordinal),
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: messageId(ordinal),
          rootNodeId: nodeId,
          activeAttemptId: attemptId(ordinal),
          status,
          requestedAt: at(ordinal),
          startedAt: status === "queued" ? null : at(ordinal),
          completedAt: ended,
          contextHandoffId: null,
          ...(fresh === true ? { freshContext: true } : {}),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:attempt-${ordinal}`),
        type: "run-attempt.created",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: attemptId(ordinal),
          runId: runId(ordinal),
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: ended === null ? "running" : "completed",
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:node-${ordinal}`),
        type: "node.updated",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: nodeId,
          threadId,
          runId: runId(ordinal),
          rootNodeId: nodeId,
          parentNodeId: null,
          kind: "root_turn",
          status: ended === null ? "running" : "completed",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:turn-${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: ProviderTurnId.make(`turn:compacted:${ordinal}`),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId(ordinal),
          nativeTurnRef: null,
          ordinal,
          status: ended === null ? "running" : "completed",
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:message-${ordinal}`),
        type: "message.updated",
        threadId,
        runId: runId(ordinal),
        occurredAt: at(ordinal),
        payload: {
          ...authored,
          id: messageId(ordinal),
          threadId,
          runId: runId(ordinal),
          nodeId,
          role: "user",
          text,
          attachments: [],
          streaming: false,
          createdAt: at(ordinal),
          updatedAt: at(ordinal),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:prompt-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...authored,
          ...item(ordinal, ordinal * 10, status === "queued" ? "running" : "completed"),
          ...(status === "queued" ? { status: "pending" as const } : {}),
          id: TurnItemId.make(`item:compacted:prompt-${ordinal}`),
          type: "user_message",
          messageId: messageId(ordinal),
          inputIntent: status === "queued" ? "queued_turn" : "turn_start",
          text,
          attachments: [],
        },
      });
    }
    // Each collection as the ordinals of the runs it was read for. Run 1 is the helper's.
    const ordinals = (ids: ReadonlyArray<string | null>) =>
      [...new Set(ids.map((id) => Number(id?.split(":").at(-1)) || 1))].toSorted((a, b) => a - b);
    const read = (keepRunIds: ReadonlyArray<RunId> = [], keepMessageId = messageId(0)) =>
      store
        .getThreadRecords(
          threadId,
          ["runs", "attempts", "nodes", "providerTurns", "messages", "turnItems"],
          {
            messageRoles: ["user"],
            omitSettledLeafNodes: true,
            sinceLastCompaction: { keepRunIds, keepMessageId },
          },
        )
        .pipe(
          Effect.map((records) => ({
            runs: records.runs.length,
            attempts: ordinals(records.attempts.map((attempt) => attempt.runId)),
            nodes: ordinals(records.nodes.map((node) => node.runId)),
            providerTurns: ordinals(records.providerTurns.map((turn) => turn.runAttemptId)),
            messages: ordinals(records.messages.map((message) => message.runId)),
            turnItems: ordinals(records.turnItems.map((row) => row.runId)),
          })),
        );
    const all = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    // Every run is read. Turn items are the failed errors of every run, and the prompts of the
    // recent runs, of the fresh-context run 3 and of the run a model switch is measured from.
    // Run 1, the helper's, holds only a command item.
    const expected = (
      recent: ReadonlyArray<number>,
      prompts: ReadonlyArray<number> = [...recent, 3],
    ) => ({
      runs: 15,
      attempts: recent,
      nodes: recent,
      providerTurns: recent,
      messages: recent,
      turnItems: [...new Set([5, ...prompts])].toSorted((a, b) => a - b),
    });

    // Run 5 failed, and nothing is compacted yet, so the whole history is current.
    yield* store.apply({
      id: EventId.make("event:compacted:error-5"),
      type: "turn-item.updated",
      threadId,
      runId: runId(5),
      nodeId: rootNodeId(5),
      driver,
      occurredAt: at(5),
      payload: {
        ...item(5, 52, "failed"),
        id: TurnItemId.make("item:compacted:error-5"),
        type: "error",
        failure: {
          class: "usage_limit",
          message: "Plan limit reached.",
          resetAt: "2099-01-01T00:00:00.000Z",
          code: "usageLimitExceeded",
          retryable: null,
        },
      },
    });
    assert.deepEqual(yield* read(), { ...expected(all), turnItems: [1, ...all] });

    // The window starts at the compaction's run. Queued run 2 and held run 4 are older but had
    // not ended by then.
    yield* compaction(7, "completed");
    assert.deepEqual(yield* read(), expected([2, 4, 7, 8, 9, 10, 11, 12, 13, 14, 15]));

    // The latest compaction wins.
    yield* compaction(11, "completed");
    const latest = expected([2, 4, 11, 12, 13, 14, 15]);
    assert.deepEqual(yield* read(), latest);

    // A compaction that was rolled back, failed or is still running does not move the window.
    yield* compaction(13, "completed");
    yield* compaction(14, "failed");
    yield* compaction(15, "running");
    assert.deepEqual(yield* read(), latest);

    // A named run and the run that holds a re-sent message are read too.
    assert.deepEqual(
      yield* read([runId(3)], messageId(6)),
      expected([2, 3, 4, 6, 11, 12, 13, 14, 15]),
    );

    // Only an unfiltered read with runs narrows its prompts; any other read keeps its filter.
    const itemRuns = (fields: ReadonlyArray<"runs" | "turnItems">, filter: object) =>
      store
        .getThreadRecords(threadId, fields, {
          sinceLastCompaction: { keepRunIds: [], keepMessageId: messageId(0) },
          ...filter,
        })
        .pipe(Effect.map((records) => ordinals(records.turnItems.map((row) => row.runId))));
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [runId(5)] }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [] }), []);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunId: runId(5) }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { runIds: [runId(15)] }), [1, ...all]);
    assert.deepEqual(yield* itemRuns(["turnItems"], {}), [1, ...all]);

    // A command also skips the node and the provider thread of each settled task. Tasks ended on
    // both sides of the compaction; one ran in the provider thread the thread's own runs use.
    const addProviderThread = (id: ProviderThreadId, appThreadId: ThreadId) =>
      store.apply({
        id: EventId.make(`event:compacted:${id}`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: created,
        payload: providerThreadFixture({
          id,
          appThreadId,
          driver,
          providerInstanceId,
          status: "idle",
          createdAt: created,
        }),
      });
    yield* addProviderThread(providerThreadId, threadId);
    for (const [name, ordinal, delivery] of [
      ["old-delivered", 5, "delivered"],
      ["old-pending", 5, "pending"],
      ["old-own-thread", 5, "delivered"],
      ["recent-delivered", 12, "delivered"],
      ["recent-pending", 12, "pending"],
    ] as const) {
      const id = NodeId.make(`node:compacted:task:${name}`);
      const taskProviderThreadId =
        name === "old-own-thread"
          ? providerThreadId
          : ProviderThreadId.make(`provider-thread:compacted:task:${name}`);
      if (taskProviderThreadId !== providerThreadId) {
        yield* addProviderThread(
          taskProviderThreadId,
          ThreadId.make(`thread:compacted:child:${name}`),
        );
      }
      const task = {
        id,
        threadId,
        runId: runId(ordinal),
        parentNodeId: rootNodeId(ordinal),
        status: "completed",
        startedAt: at(ordinal),
        completedAt: at(ordinal),
      } as const;
      yield* store.apply({
        id: EventId.make(`event:compacted:task:${name}`),
        type: "subagent.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: id,
        driver,
        providerInstanceId,
        occurredAt: at(ordinal),
        payload: {
          ...task,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: taskProviderThreadId,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Do the work",
          title: name,
          model: null,
          completionDelivery: { state: delivery, observedByRunId: null },
          result: null,
          updatedAt: at(ordinal),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:task-node:${name}`),
        type: "node.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: id,
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...task,
          rootNodeId: rootNodeId(ordinal),
          kind: "subagent",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
        },
      });
    }
    const names = (ids: ReadonlyArray<string>) => ids.map((id) => id.split(":").at(-1)).toSorted();
    const readWithTasks = (filter: ProjectionStore.ProjectionRecordFilter) =>
      store
        .getThreadRecords(
          threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "providerThreads",
            "providerTurns",
            "messages",
            "turnItems",
          ],
          { messageRoles: ["user"], omitSettledLeafNodes: true, ...filter },
        )
        .pipe(
          Effect.map((records) => ({
            runs: names(records.runs.map((run) => run.id)),
            turnItems: names(records.turnItems.map((row) => row.id)),
            attempts: names(records.attempts.map((attempt) => attempt.id)),
            rootNodes: names(
              records.nodes.flatMap((node) => (node.kind === "root_turn" ? [node.id] : [])),
            ),
            taskNodes: names(
              records.nodes.flatMap((node) => (node.kind === "subagent" ? [node.id] : [])),
            ),
            providerThreads: names(records.providerThreads.map((thread) => thread.id)),
            providerTurns: names(records.providerTurns.map((turn) => turn.id)),
            messages: names(records.messages.map((message) => message.id)),
          })),
        );
    const window = {
      sinceLastCompaction: { keepRunIds: [runId(3)], keepMessageId: messageId(6) },
    };
    const windowed = yield* readWithTasks(window);
    const unsettled = yield* readWithTasks({ omitSettledSubagentRecords: true });
    const both = yield* readWithTasks({ ...window, omitSettledSubagentRecords: true });
    // Each filter alone keeps records the other one drops.
    assert.deepEqual(windowed.taskNodes, ["recent-delivered", "recent-pending"]);
    assert.lengthOf(windowed.providerThreads, 5);
    assert.deepEqual(unsettled.taskNodes, ["old-pending", "recent-pending"]);
    assert.deepEqual(unsettled.providerThreads, ["compacted", "old-pending", "recent-pending"]);
    assert.lengthOf(unsettled.rootNodes, all.length);
    assert.lengthOf(unsettled.runs, 15);
    // Together: every run and the provider thread the runs use stay, and the windowed records are
    // read for the recent and named runs, less each settled task's node.
    const recentRuns = ["11", "12", "13", "14", "15", "2", "3", "4", "6"];
    assert.deepEqual(both, {
      ...unsettled,
      turnItems: windowed.turnItems,
      attempts: recentRuns,
      rootNodes: recentRuns,
      taskNodes: ["recent-pending"],
      providerTurns: recentRuns,
      messages: recentRuns,
    });
    const keptUnsettled = new Map(Object.entries(unsettled));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(windowed).map(([key, kept]) => [
          key,
          kept.filter((name) => keptUnsettled.get(key)?.includes(name)),
        ]),
      ),
      both,
    );

    // A prompt that clients do not show cannot anchor a model switch. With the recent ones, and
    // run 4's, folded into async answers, the switch is measured from run 10, so its prompt is
    // read, with run 9's from the same batch.
    const storedRuns = (yield* store.getThreadRecords(threadId, ["runs"])).runs;
    for (const ordinal of [4, 11, 12, 14, 15]) {
      yield* store.apply({
        id: EventId.make(`event:compacted:async-run-${ordinal}`),
        type: "run.updated",
        threadId,
        occurredAt: at(ordinal),
        payload: {
          ...storedRuns.find((run) => run.id === runId(ordinal))!,
          userMessageId: MessageId.make(`async-answer:${ordinal}`),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:async-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: rootNodeId(ordinal),
        driver,
        occurredAt: at(ordinal),
        payload: {
          createdBy: "user",
          creationSource: "web",
          ...item(ordinal, ordinal * 10, "completed"),
          id: TurnItemId.make(`item:compacted:prompt-${ordinal}`),
          type: "user_message",
          messageId: MessageId.make(`async-answer:${ordinal}`),
          inputIntent: "turn_start",
          text: `Answer ${ordinal}`,
          attachments: [],
        },
      });
    }
    assert.deepEqual(
      (yield* read()).turnItems,
      expected([2, 4, 11, 12, 13, 14, 15], [2, 3, 4, 9, 10, 11, 12, 13, 14, 15]).turnItems,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("record reads filter notification sources without dropping matching message bodies", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("notification-filter");
    const now = yield* DateTime.now;
    for (const [id, role, kind] of [
      ["ordinary", "user", null],
      ["monitor", "user", "monitor"],
      ["system", "user", "system"],
      ["assistant-monitor", "assistant", "monitor"],
      ["wake", "user", "wake"],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`notification-filter:${id}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: MessageId.make(id),
          threadId,
          runId: null,
          nodeId: null,
          createdBy: "agent",
          creationSource: "server",
          role,
          text: `Complete body for ${id}`,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          ...(kind === null
            ? {}
            : kind === "wake"
              ? {
                  delegatedCompletion: {
                    parentRunId: RunId.make("run:wake-parent"),
                    generation: 1,
                    taskIds: [],
                  },
                }
              : {
                  notification: {
                    source: { kind },
                    outcome: "updated",
                    summary: "Background notification",
                  },
                }),
        },
      });
    }
    const matching = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      monitorNotificationsOnly: true,
    });
    assert.deepEqual(
      matching.messages.map((message) => [message.id, message.text]),
      [["monitor", "Complete body for monitor"]],
    );
    const delegatedTaskMessages = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      delegatedTaskMessagesOnly: true,
    });
    assert.deepEqual(
      delegatedTaskMessages.messages.map((message) => message.id),
      ["monitor", "wake"],
    );
    const { statements, tracer } = traceSqlStatements();
    const userMessages = yield* store
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(Effect.withTracer(tracer));
    assert.lengthOf(userMessages.messages, 4);
    const ordinalLookup = statements.find((statement) => statement.includes("MIN(ordinal)"));
    // User-only reads must seek the message-ordinal index instead of scanning every turn item.
    yield* assertReadsThroughMessageOrdinalIndex(ordinalLookup, ["thread_id=?", "<expr>=?"]);
    // With every user item loaded, the items give the order and the lookup does not run.
    const withItems = traceSqlStatements();
    const ordered = yield* store
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["user"],
        turnItemTypes: ["user_message"],
      })
      .pipe(Effect.withTracer(withItems.tracer));
    assert.deepEqual(ordered.messages, userMessages.messages);
    assert.isFalse(withItems.statements.some((statement) => statement.includes("MIN(ordinal)")));
    assert.lengthOf((yield* store.getThreadRecords(threadId, ["messages"])).messages, 5);
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["messages"], {
        monitorNotificationsOnly: true,
      })).messages,
      2,
    );
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["messages"], {
        monitorNotificationsOnly: false,
      })).messages,
      5,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads a delegated child's recent, unfinished and task runs without its history", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delegated-child-runs");
    const first = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const at = (minutes: number) => DateTime.add(first.requestedAt, { minutes: minutes + 60 });
    const id = (ordinal: number) => RunId.make(`run:delegated-child-runs:${ordinal}`);
    const unstartedCancel = { status: "cancelled", startedAt: null } as const;
    for (const [ordinal, patch] of [
      [3, { status: "running", completedAt: null }],
      // Unstarted cancelled runs are outside the window's index: one ends after the floor.
      [4, { ...unstartedCancel, completedAt: at(20) }],
      [5, { ...unstartedCancel, completedAt: at(1) }],
      ...[2, 6, 7, 8, 9, 10, 11, 12].map((ordinal) => [ordinal, {}] as const),
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:delegated-child-runs:${ordinal}`),
        type: "run.created",
        threadId,
        runId: id(ordinal),
        occurredAt: first.requestedAt,
        payload: {
          ...first,
          id: id(ordinal),
          ordinal,
          status: "completed",
          startedAt: at(ordinal),
          completedAt: at(ordinal),
          delegatedTaskId: NodeId.make(`node:delegated-child-runs:task:${ordinal}`),
          ...patch,
        },
      });
    }
    const taskIds = [NodeId.make("node:delegated-child-runs:task:2")];
    const bounded = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 3 });
    assert.equal(bounded.runsFloor?.id, id(11));
    assert.deepEqual(
      bounded.runs.map((run) => run.id),
      [2, 3, 4, 11, 12].map(id),
    );
    const whole = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 100 });
    assert.isUndefined(whole.runsFloor);
    assert.deepEqual(
      whole.runs.map((run) => run.id),
      (yield* store.getThreadRecords(threadId, ["runs"])).runs.map((run) => run.id),
    );
  }).pipe(Effect.provide(layerTest)),
);

const messageOrdinalsReadThroughTheirIndex = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make("thread:message-ordinals");
  yield* store.apply(recordsThreadCreated(threadId));
  const conversation = (name: string, firstOrdinal: number) => {
    const runId = RunId.make(`run:${name}`);
    const nodeId = NodeId.make(`node:${name}:root`);
    const user = MessageId.make(`message:${name}:user`);
    const assistant = MessageId.make(`message:${name}:assistant`);
    const item = (index: number) => ({
      id: TurnItemId.make(`item:${name}:${index}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: firstOrdinal + index,
      status: "completed",
      title: null,
      startedAt: recordsAt(2),
      completedAt: recordsAt(2),
      updatedAt: recordsAt(2),
    });
    const message = (id: MessageId, role: "user" | "assistant", second: number) => ({
      id: EventId.make(`event:${id}`),
      type: "message.updated",
      threadId,
      occurredAt: recordsAt(second),
      payload: messageFixture({
        createdBy: role === "user" ? "user" : "agent",
        creationSource: role === "user" ? "web" : "provider",
        id,
        threadId,
        runId,
        nodeId,
        role,
        text: `${name} ${role}`,
        createdAt: recordsAt(second),
      }),
    });
    const turnItem = (index: number, payload: object) => ({
      id: EventId.make(`event:item:${name}:${index}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: recordsAt(2),
      payload: { ...item(index), ...payload },
    });
    const events = [
      message(assistant, "assistant", 1),
      message(user, "user", 2),
      turnItem(0, {
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: user,
        inputIntent: "turn_start",
        text: `${name} user`,
        attachments: [],
      }),
      // A message streamed over two items keeps its first ordinal.
      ...[1, 2].map((index) =>
        turnItem(index, {
          type: "assistant_message",
          messageId: assistant,
          text: `${name} assistant ${index}`,
          streaming: false,
        }),
      ),
      turnItem(3, {
        type: "dynamic_tool",
        toolName: "tool",
        input: {},
        output: { messageId: user },
      }),
    ];
    return { events, user, assistant };
  };
  const first = conversation("first", 1);
  const second = conversation("second", 10);
  for (const event of [...first.events, ...second.events]) yield* store.apply(event as never);

  const { statements, tracer } = traceSqlStatements();
  const indexed = yield* store
    .getThreadRecords(threadId, ["messages"])
    .pipe(Effect.withTracer(tracer));
  yield* assertReadsThroughMessageOrdinalIndex(
    statements.find((statement) => statement.includes("MIN(ordinal) AS ordinal")),
    ["thread_id=?"],
  );
  assert.deepEqual(
    indexed.messages.map((message) => message.id),
    [first.user, first.assistant, second.user, second.assistant],
  );
  // A narrow read (ids, runs or one role) seeks only its own messages in the same index.
  const narrowReads = [
    {
      filter: { messageIds: [second.assistant, first.user] },
      loaded: [first.user, second.assistant],
    },
    { filter: { messageRunIds: [RunId.make("run:first")] }, loaded: [first.user, first.assistant] },
    { filter: { messageRoles: ["user" as const] }, loaded: [first.user, second.user] },
  ];
  for (const { filter, loaded } of narrowReads) {
    const narrow = traceSqlStatements();
    const narrowed = yield* store
      .getThreadRecords(threadId, ["messages"], filter)
      .pipe(Effect.withTracer(narrow.tracer));
    assert.deepEqual(
      narrowed.messages.map((message) => message.id),
      loaded,
    );
    const bounded = narrow.statements.find((statement) =>
      statement.includes("MIN(ordinal) AS ordinal"),
    );
    yield* assertReadsThroughMessageOrdinalIndex(bounded, ["thread_id=?", "<expr>=?"]);
  }
});

it.effect("reads message ordinals through their index", () =>
  messageOrdinalsReadThroughTheirIndex.pipe(Effect.provide(layerTest)),
);

const restartCancelledWorkSurvivesStaleRunUpdate = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work-stale-update");
  const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:recorded"),
    type: "run.background-work-cancelled",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { runId: run.id, restartCancelledBackgroundWork: work },
  });
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:completed"),
    type: "run.updated",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { ...run, status: "completed", completedAt: now },
  });
  const updated = (yield* store.getThreadProjection(threadId)).runs[0];
  assert.equal(updated?.status, "completed");
  assert.deepEqual(updated?.restartCancelledBackgroundWork, work);
});

const threadWorktreePathsIncludeArchivedOnRequest = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const create = (id: string, input: { worktreePath: string | null; archived?: boolean }) => {
    const threadId = ThreadId.make(id);
    const thread = threadFixture({
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: threadId,
      projectId: ProjectId.make("project:worktree-paths"),
      title: `Title for ${id}`,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: input.worktreePath === null ? null : id,
      worktreePath: input.worktreePath,
      createdAt: now,
      archivedAt: input.archived === true ? now : null,
    });
    return store
      .apply({
        id: EventId.make(`event:${id}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      })
      .pipe(Effect.as(thread));
  };
  yield* create("thread:active", { worktreePath: "/worktrees/active" });
  yield* create("thread:archived", { worktreePath: "/worktrees/archived", archived: true });
  yield* create("thread:local", { worktreePath: null });
  const deleted = yield* create("thread:deleted", { worktreePath: "/worktrees/deleted" });
  yield* store.apply({
    id: EventId.make("event:thread:deleted:deleted"),
    type: "thread.deleted",
    threadId: deleted.id,
    occurredAt: now,
    payload: { ...deleted, deletedAt: now },
  });

  assert.deepEqual(yield* store.getThreadWorktreePaths(), [
    { threadId: ThreadId.make("thread:active"), worktreePath: "/worktrees/active" },
  ]);
  assert.deepEqual(yield* store.getThreadWorktreePaths({ includeArchived: true }), [
    { threadId: ThreadId.make("thread:active"), worktreePath: "/worktrees/active" },
    { threadId: ThreadId.make("thread:archived"), worktreePath: "/worktrees/archived" },
  ]);
});

const commandReadsSkipSettledLeafNodes = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const sharedSessionId = ProviderSessionId.make("session:settled-subagents:shared");
  const now = yield* DateTime.now;
  const threadId = yield* addRolledBackRecoveryCandidate("settled-leaf-nodes");
  const settledRun = (yield* store.getThreadProjection(threadId)).runs[0]!;
  const activeRun = {
    ...settledRun,
    id: RunId.make("run:settled-leaf-nodes:active"),
    ordinal: 2,
    userMessageId: MessageId.make("message:settled-leaf-nodes:active"),
    rootNodeId: NodeId.make("node:settled-leaf-nodes:active-root"),
    status: "running" as const,
    completedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:settled-leaf-nodes:active-run"),
    type: "run.created",
    threadId,
    runId: activeRun.id,
    nodeId: activeRun.rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: activeRun,
  });
  const nodes = [
    ["settled-root", settledRun, "root_turn", "completed"],
    ["settled-tool", settledRun, "tool_call", "completed"],
    ["settled-message", settledRun, "assistant_message", "failed"],
    ["settled-reasoning", settledRun, "reasoning", "cancelled"],
    ["settled-subagent", settledRun, "subagent", "completed"],
    ["settled-run-live-tool", settledRun, "tool_call", "running"],
    ["settled-run-todo", settledRun, "todo_list", "running"],
    ["active-run-done-tool", activeRun, "tool_call", "completed"],
    ["active-run-todo", activeRun, "todo_list", "running"],
  ] as const;
  for (const [name, run, kind, status] of nodes) {
    const id = NodeId.make(`node:settled-leaf-nodes:${name}`);
    yield* store.apply({
      id: EventId.make(`event:settled-leaf-nodes:${name}`),
      type: "node.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        rootNodeId: kind === "root_turn" ? id : run.rootNodeId!,
        parentNodeId: kind === "root_turn" ? null : run.rootNodeId,
        kind,
        status,
        countsForRun: kind === "root_turn",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
      },
    });
    if (kind === "todo_list") {
      yield* store.apply({
        id: EventId.make(`event:settled-leaf-nodes:${name}:plan`),
        type: "plan.updated",
        threadId,
        runId: run.id,
        nodeId: id,
        driver,
        occurredAt: now,
        payload: {
          id: PlanId.make(`plan:settled-leaf-nodes:${name}`),
          threadId,
          runId: run.id,
          nodeId: id,
          status: "active",
          kind: "todo_list",
          steps: [],
        },
      });
    }
  }
  const nodeNames = (records: { readonly nodes: ReadonlyArray<{ readonly id: string }> }) =>
    records.nodes
      .map((node) => node.id.replace("node:settled-leaf-nodes:", ""))
      .filter((name) => nodes.some(([candidate]) => candidate === name))
      .toSorted();

  assert.deepEqual(
    nodeNames(yield* store.getThreadRecords(threadId, ["nodes"], { omitSettledLeafNodes: true })),
    [
      "active-run-done-tool",
      "active-run-todo",
      "settled-root",
      "settled-run-live-tool",
      "settled-run-todo",
      "settled-subagent",
    ],
  );
  assert.deepEqual(
    nodeNames(yield* store.getThreadRecords(threadId, ["nodes"])),
    nodes.map(([name]) => name).toSorted(),
  );
  // A todo list stays running after its run ends. Counted as live work, every old run of a
  // long thread would ride along with each window, with its nodes and subagents.
  const liveWindow = (yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 1 })).projection;
  assert.deepEqual(nodeNames(liveWindow), ["active-run-todo", "settled-run-live-tool"]);
  assert.deepEqual(
    liveWindow.plans.map((plan) => plan.id),
    [PlanId.make("plan:settled-leaf-nodes:active-run-todo")],
  );

  const subagents = [
    ["delivered", settledRun, "completed", "delivered"],
    ["acknowledged", settledRun, "failed", "acknowledged"],
    ["disposed", settledRun, "cancelled", "disposed"],
    ["pending-delivery", settledRun, "completed", "pending"],
    ["claimed", settledRun, "completed", "claimed"],
    ["no-delivery", settledRun, "interrupted", null],
    ["running", settledRun, "running", null],
    ["active-run-delivered", activeRun, "completed", "delivered"],
  ] as const;
  // A follow-up reuses its task's child thread.
  const childThreadIds: Partial<Record<(typeof subagents)[number][0], ThreadId>> = {
    delivered: ThreadId.make("thread:settled-subagents:child-a"),
    running: ThreadId.make("thread:settled-subagents:child-a"),
    "no-delivery": ThreadId.make("thread:settled-subagents:child-b"),
  };
  for (const [index, [name, run, status, delivery]] of subagents.entries()) {
    const id = NodeId.make(`node:settled-subagents:${name}`);
    const childThreadId = childThreadIds[name] ?? null;
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:item:${name}`),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: turnItemFixture({
        id: TurnItemId.make(`item:settled-subagents:${name}`),
        type: "subagent",
        threadId,
        runId: run.id,
        nodeId: id,
        ordinal: 100 + index,
        status: status === "running" ? "running" : "completed",
        title: name,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        updatedAt: now,
        subagentId: id,
        origin: "app_owned",
        driver,
        providerInstanceId,
        childThreadId,
        prompt: "Do the work",
        result: null,
      }),
    });
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:${name}`),
      type: "subagent.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        parentNodeId: run.rootNodeId!,
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: ProviderThreadId.make(`provider-thread:settled-subagents:${name}`),
        childThreadId,
        nativeTaskRef: null,
        prompt: "Do the work",
        title: name,
        model: null,
        ...(delivery === null
          ? {}
          : { completionDelivery: { state: delivery, observedByRunId: null } }),
        status,
        result: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        updatedAt: now,
      },
    });
    // Each task has a node in this thread and a provider thread in its child thread.
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:node:${name}`),
      type: "node.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        parentNodeId: run.rootNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
      },
    });
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:provider-thread:${name}`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThreadFixture({
        id: ProviderThreadId.make(`provider-thread:settled-subagents:${name}`),
        appThreadId: ThreadId.make(`thread:settled-subagents:child:${name}`),
        driver,
        providerInstanceId, // One settled task ran in a provider session this thread also uses.
        providerSessionId: name === "acknowledged" ? sharedSessionId : null,
        status: "idle",
        createdAt: now,
      }),
    });
  }
  yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
    (provider_session_id, thread_id) VALUES (${sharedSessionId}, ${threadId})`;
  // A command drops the node and the provider thread of each task it drops. The provider thread
  // in the shared session stays: detaching that session probes it for background work.
  const kept = ["active-run-delivered", "claimed", "no-delivery", "pending-delivery", "running"];
  const commandTrace = traceSqlStatements();
  const commandRecords = yield* store
    .getThreadRecords(threadId, ["nodes", "providerThreads"], {
      omitSettledLeafNodes: true,
      omitSettledSubagentRecords: true,
    })
    .pipe(Effect.withTracer(commandTrace.tracer));
  assert.deepEqual(
    commandRecords.nodes
      .flatMap((node) => (node.kind === "subagent" ? [node.id.split(":").at(-1)] : []))
      .toSorted(),
    // A subagent node that no task record names stays.
    [...kept, "settled-subagent"],
  );
  assert.deepEqual(
    commandRecords.providerThreads.map((thread) => thread.id.split(":").at(-1)).toSorted(),
    ["acknowledged", ...kept],
  );
  assert.lengthOf(
    (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads,
    subagents.length,
  );
  // Both reads stay inside their indexes: no scan of the thread's nodes or provider threads.
  // A dispatcher's statistics: the mostly NULL owner and session indexes match every row.
  yield* sql`ANALYZE orchestration_v2_projection_provider_threads`;
  yield* sql`DELETE FROM sqlite_stat1 WHERE tbl = 'orchestration_v2_projection_provider_threads'`;
  for (const [index, stat] of [
    ["sqlite_autoindex_orchestration_v2_projection_provider_threads_1", "5531 1"],
    ["orchestration_v2_projection_provider_threads_thread_idx", "5531 1"],
    ["orchestration_v2_projection_provider_threads_owner_idx", "5531 5531"],
    ["orchestration_v2_projection_provider_threads_session_idx", "5531 2766"],
  ] as const) {
    yield* sql`INSERT INTO sqlite_stat1 VALUES ('orchestration_v2_projection_provider_threads', ${index}, ${stat})`;
  }
  yield* sql`ANALYZE sqlite_schema`;
  for (const [table, seeks] of [
    [
      "nodes",
      [
        "SEARCH node USING INTEGER PRIMARY KEY",
        "SEARCH settled USING COVERING INDEX",
        "SEARCH settled_node USING COVERING INDEX",
        "subagents_settled_idx (thread_id=?)",
        "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
      ],
    ],
    [
      "provider_threads",
      [
        "SEARCH orchestration_v2_projection_provider_threads USING INTEGER PRIMARY KEY",
        "provider_threads_session_idx (provider_session_id=?)",
        "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
      ],
    ],
  ] as const) {
    const query = commandTrace.statements.find((statement) =>
      statement.includes(`FROM orchestration_v2_projection_${table}`),
    );
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
      .map((row) => row.detail)
      .join("\n");
    for (const seek of seeks) assert.include(plan, seek);
    assert.notInclude(plan, `SCAN orchestration_v2_projection_${table}`);
  }
  const subagentNames = (records: {
    readonly subagents: ReadonlyArray<{ readonly title: string | null }>;
  }) => records.subagents.map((subagent) => subagent.title ?? "").toSorted();
  assert.deepEqual(
    subagentNames(
      yield* store.getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true }),
    ),
    ["active-run-delivered", "claimed", "no-delivery", "pending-delivery", "running"],
  );
  assert.deepEqual(
    subagentNames(yield* store.getThreadRecords(threadId, ["subagents"])),
    subagents.map(([name]) => name).toSorted(),
  );
  // A command about one settled task keeps it, and reads only its node and turn item.
  const deliveredId = NodeId.make("node:settled-subagents:delivered");
  const forTask = yield* store.getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
    omitSettledSubagents: { except: [deliveredId] },
    nodeIds: [NodeId.make("node:settled-leaf-nodes:settled-tool")],
    turnItemNodeIds: [deliveredId],
  });
  assert.deepEqual(subagentNames(forTask), [
    "active-run-delivered",
    "claimed",
    "delivered",
    "no-delivery",
    "pending-delivery",
    "running",
  ]);
  assert.deepEqual(nodeNames(forTask), ["settled-tool"]);
  assert.deepEqual(
    forTask.turnItems.map((item) => item.title),
    ["delivered"],
  );
  assert.strictEqual(yield* store.getSubagentCount(threadId), subagents.length);
  assert.deepEqual(
    [...(yield* store.listAppOwnedChildThreadIds(threadId))],
    [childThreadIds.delivered, childThreadIds["no-delivery"]],
  );
});

const runlessNativeSubagentNeedsRecovery = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("runless-native-recovery");
  const now = yield* DateTime.now;
  const id = NodeId.make("node:runless-native-recovery");
  assert.notInclude(yield* store.getRecoveryThreadIds("runtime"), threadId);
  for (const status of ["pending", "running", "waiting", "completed"] as const) {
    yield* store.apply({
      id: EventId.make(`event:runless-native-recovery:${status}`),
      type: "subagent.updated",
      threadId,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: subagentFixture({
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:runless-native-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        nativeTaskRef: { driver, nativeId: "runless-native", strength: "strong" },
        prompt: "Do the work",
        title: "Workflow member",
        status,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        updatedAt: now,
      }),
    });
    assert.equal(
      (yield* store.getRecoveryThreadIds("runtime")).includes(threadId),
      status !== "completed",
    );
  }
});

const subagentRecordsSelectById = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("subagent-records-by-id");
  const now = yield* DateTime.now;
  const ids = [NodeId.make("node:subagent-by-id:a"), NodeId.make("node:subagent-by-id:b")];
  for (const id of ids) {
    yield* store.apply({
      id: EventId.make(`event:${id}`),
      type: "subagent.updated",
      threadId,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: subagentFixture({
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:subagent-by-id:parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        prompt: "Do the work",
        title: "Delegated task",
        status: "running",
        startedAt: now,
        updatedAt: now,
      }),
    });
  }
  const read = (subagentIds?: ReadonlyArray<NodeId>) =>
    store
      .getThreadRecords(threadId, ["subagents"], subagentIds === undefined ? {} : { subagentIds })
      .pipe(Effect.map(({ subagents }) => subagents.map((task) => task.id)));
  assert.deepEqual(yield* read(), ids);
  assert.deepEqual(yield* read([ids[1]!]), [ids[1]]);
  assert.deepEqual(yield* read([]), []);
});

const snapshotsReadDeletedThreadAsMissing = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make("thread:records:deleted-snapshot");
  const created: { readonly payload: object } = recordsThreadCreated(threadId);
  yield* store.apply(created as never);
  assert.equal((yield* store.getThreadSnapshot(threadId)).projection.thread.id, threadId);
  yield* store.apply({
    id: EventId.make(`event:${threadId}:deleted`),
    type: "thread.deleted",
    threadId,
    providerInstanceId,
    occurredAt: recordsAt(1),
    payload: { ...created.payload, deletedAt: recordsAt(1) },
  } as never);

  for (const read of [
    store.getThreadSnapshot(threadId),
    store.getThreadSnapshotWindow(threadId, { rowLimit: 10 }),
  ]) {
    assert.equal((yield* Effect.flip(read))._tag, "ProjectionStoreThreadNotFoundError");
  }
  // Forks of the thread still read its rows.
  assert.equal((yield* store.getThreadProjection(threadId)).thread.id, threadId);
});

it.layer(layerTest)("ProjectionStoreV2: records and reads", (it) => {
  it.effect("returns a typed read error for malformed stored plan JSON", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("corrupt-plan");
      const planId = PlanId.make("plan:corrupt");
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, node_id, kind, status, payload_json)
        VALUES (${planId}, ${threadId}, 'node:corrupt-plan', 'proposed_plan', 'active', '{broken')`;

      const failure = yield* store
        .getPlan(threadId, planId)
        .pipe(
          Effect.flip,
          Effect.ensuring(
            Effect.orDie(
              sql`DELETE FROM orchestration_v2_projection_plans WHERE plan_id = ${planId}`,
            ),
          ),
        );
      assert.strictEqual(failure._tag, "ProjectionStoreReadError");
    }),
  );

  // regression: #25157 streamed payloads are not re-parsed to read their indexed timestamps
  it.effect("indexes streamed payload timestamps without parsing the payload JSON", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("streamed-payload-parse");
      const runId = RunId.make("run:streamed-payload-parse:rolled-back");
      const createdAt = DateTime.makeUnsafe("2026-01-02T03:04:05.006Z");
      const updatedAt = DateTime.makeUnsafe("2026-01-02T03:04:06.007Z");
      const text = "x".repeat(128 * 1024);
      const messageId = MessageId.make("message:streamed-payload-parse");
      const itemId = TurnItemId.make("item:streamed-payload-parse");

      const parsedPayloads = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.spyOn(JSON, "parse")),
        (parse) =>
          Effect.gen(function* () {
            yield* store.apply({
              id: EventId.make("event:streamed-payload-parse:message"),
              type: "message.updated",
              threadId,
              occurredAt: updatedAt,
              payload: messageFixture({
                createdBy: "agent",
                creationSource: "server",
                id: messageId,
                threadId,
                runId,
                role: "assistant",
                text,
                streaming: true,
                createdAt,
                updatedAt,
              }),
            });
            yield* store.apply({
              id: EventId.make("event:streamed-payload-parse:item"),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: updatedAt,
              payload: turnItemFixture({
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                ordinal: 1,
                type: "assistant_message",
                status: "running",
                title: "Assistant",
                messageId,
                text,
                streaming: true,
                startedAt: createdAt,
                completedAt: null,
                updatedAt,
              }),
            });
            return parse.mock.calls
              .filter(([json]) => typeof json === "string" && json.includes(text))
              .map(([json]) => (JSON.parse(json) as { readonly id: string }).id);
          }),
        (parse) => Effect.sync(() => parse.mockRestore()),
      );

      assert.deepStrictEqual(parsedPayloads, []);
      assert.deepStrictEqual(
        yield* sql`
          SELECT created_at, updated_at FROM orchestration_v2_projection_messages
          WHERE message_id = ${messageId}
        `,
        [{ created_at: DateTime.formatIso(createdAt), updated_at: DateTime.formatIso(updatedAt) }],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT updated_at FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${itemId}
        `,
        [{ updated_at: DateTime.formatIso(updatedAt) }],
      );
    }),
  );

  it.effect(
    "SQL recovery selects unfinished runless native subagents",
    () => runlessNativeSubagentNeedsRecovery,
  );
  it.effect(
    "snapshot reads report a deleted thread as missing",
    () => snapshotsReadDeletedThreadAsMissing,
  );
  it.effect(
    "worktree path lookups skip deleted threads, and can include archived ones",
    () => threadWorktreePathsIncludeArchivedOnRequest,
  );

  it.effect(
    "keeps restart-cancelled work through a stale run.updated",
    () => restartCancelledWorkSurvivesStaleRunUpdate,
  );
  it.effect("keeps recorded run fields consistent across memory, SQLite, and Cockpit", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:run-update-parity");
      const threadCreated = testEvents.threadCreated({
        id: "event:run-update-parity:thread",
        occurredAt: recordsAt(0),
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:run-update-parity"),
          title: "Run update parity",
          modelSelection,
          createdAt: recordsAt(0),
        }),
      });
      const run = runFixture({
        id: RunId.make("run:run-update-parity"),
        threadId,
        modelSelection,
        userMessageId: MessageId.make("message:run-update-parity"),
        status: "running",
        requestedAt: recordsAt(0),
      });
      const recorded = {
        workspace: { status: "unavailable", reason: "Recorded workspace" },
        rolledBackAt: recordsAt(2),
        output: { value: "recorded", submittedAt: DateTime.formatIso(recordsAt(1)) },
        delegatedCompletion: { disposition: "stopped", nextGeneration: 2, delivery: null },
        restartCancelledBackgroundWork: [{ kind: "subagent", label: "Cancelled subagent" }],
        explicitQueue: true,
      } satisfies Partial<OrchestrationV2Run>;
      const recordedRun = {
        id: EventId.make("event:run-update-parity:recorded"),
        type: "run.created",
        threadId,
        runId: run.id,
        occurredAt: recordsAt(2),
        payload: { ...run, ...recorded },
      } as const;
      yield* store.apply(threadCreated);
      yield* store.apply(recordedRun);
      let memory = ProjectionStore.applyToProjection(
        ProjectionStore.emptyProjection(threadCreated),
        recordedRun,
      );
      const encodeProjectionRaw = Schema.encodeEffect(
        Schema.toCodecJson(OrchestrationV2ThreadProjection),
      );
      const encodeProjection = (value: OrchestrationV2ThreadProjection) =>
        encodeProjectionRaw(value).pipe(
          Effect.map((encoded) => encoded as unknown as WireOrchestrationV2ThreadProjection),
        );
      const encodeEvent = Schema.encodeEffect(OrchestrationV2DomainEventJson);
      let cockpit = yield* encodeProjection(memory);

      const stale = {
        ...run,
        status: "completed",
        completedAt: recordsAt(3),
        workspace: { status: "unavailable", reason: "Stale workspace" },
        rolledBackAt: recordsAt(1),
        output: { value: "stale", submittedAt: DateTime.formatIso(recordsAt(0)) },
      } satisfies OrchestrationV2Run;
      const replacement = {
        delegatedCompletion: { ...recorded.delegatedCompletion, nextGeneration: 3 },
        restartCancelledBackgroundWork: [],
      };
      for (const [name, payload, expected] of [
        ["omitted", stale, { ...stale, ...recorded }],
        ["supplied", { ...stale, ...replacement }, { ...stale, ...recorded, ...replacement }],
      ] as const) {
        const event = {
          id: EventId.make(`event:run-update-parity:${name}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: recordsAt(3),
          payload,
        } as const;
        memory = ProjectionStore.applyToProjection(memory, event);
        yield* store.apply(event);
        const sqlite = yield* store.getThreadProjection(threadId);
        const updated = applyOrchestrationV2ProjectionEvent(
          cockpit,
          (yield* encodeEvent(event)) as WireOrchestrationV2DomainEvent,
        );
        assert.isNotNull(updated);
        assert.deepEqual(memory.runs, [expected]);
        assert.deepEqual(sqlite.runs, [expected]);
        assert.deepEqual<unknown>(updated.runs, (yield* encodeProjection(memory)).runs);
        cockpit = updated;
      }

      // Legacy rollback event without rolledBackAt must synthesize rolledBackAt from completedAt identically across memory, SQLite, and Cockpit.
      const legacyRunId = RunId.make("run:run-update-parity-legacy-rollback");
      const legacyCreated = {
        id: EventId.make("event:run-update-parity:legacy-created"),
        type: "run.created",
        threadId,
        runId: legacyRunId,
        occurredAt: recordsAt(4),
        payload: {
          ...run,
          id: legacyRunId,
          ordinal: 2,
          status: "running",
          startedAt: recordsAt(4),
          completedAt: null,
        } satisfies OrchestrationV2Run,
      } as const;
      const legacyRollback = {
        id: EventId.make("event:run-update-parity:legacy-rollback"),
        type: "run.updated",
        threadId,
        runId: legacyRunId,
        occurredAt: recordsAt(5),
        payload: {
          ...legacyCreated.payload,
          status: "rolled_back",
          completedAt: recordsAt(5),
        } satisfies OrchestrationV2Run,
      } as const;
      for (const event of [legacyCreated, legacyRollback] as const) {
        memory = ProjectionStore.applyToProjection(memory, event);
        yield* store.apply(event);
        const updated = applyOrchestrationV2ProjectionEvent(
          cockpit,
          (yield* encodeEvent(event)) as WireOrchestrationV2DomainEvent,
        );
        assert.isNotNull(updated);
        cockpit = updated;
      }
      const sqliteAfterLegacy = yield* store.getThreadProjection(threadId);
      const memoryLegacyRun = memory.runs.find((candidate) => candidate.id === legacyRunId);
      const sqliteLegacyRun = sqliteAfterLegacy.runs.find(
        (candidate) => candidate.id === legacyRunId,
      );
      const cockpitLegacyRun = cockpit.runs.find((candidate) => candidate.id === legacyRunId);
      assert.deepEqual(memoryLegacyRun?.rolledBackAt, recordsAt(5));
      assert.deepEqual(sqliteLegacyRun?.rolledBackAt, recordsAt(5));
      assert.equal(cockpitLegacyRun?.rolledBackAt, DateTime.formatIso(recordsAt(5)));
      assert.deepEqual<unknown>(cockpit.runs, (yield* encodeProjection(memory)).runs);
    }),
  );
  it.effect("records restart-cancelled work without regressing a run that completed since", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:recorded"),
        type: "run.background-work-cancelled",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { runId: run.id, restartCancelledBackgroundWork: work },
      });
      const recorded = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.equal(recorded?.status, "completed");
      assert.deepEqual(recorded?.restartCancelledBackgroundWork, work);
      const [recovery] = (yield* store.getThreadRecords(threadId, ["runs"], {
        runIds: [run.id],
      })).runs;
      assert.equal(recovery?.status, "completed");
      assert.deepEqual(recovery?.restartCancelledBackgroundWork, work);
    }),
  );
  it.effect("record reads select subagents by id", () => subagentRecordsSelectById);
  it.effect(
    "command reads skip finished leaf nodes of finished runs",
    () => commandReadsSkipSettledLeafNodes,
  );
  it.effect("preserves stored provider usage when a terminal update omits it", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:provider-usage-reload");
      const providerThreadId = ProviderThreadId.make("provider-thread:provider-usage-reload");
      const providerTurnId = ProviderTurnId.make("provider-turn:provider-usage-reload");
      const nodeId = NodeId.make("node:provider-usage-reload");
      const initialUsage = {
        usedTokens: 12_000,
        maxTokens: 200_000,
        inputTokens: 11_000,
        outputTokens: 1_000,
        updatedAt: "2026-08-29T12:00:00.000Z",
      } as const;
      const replacementUsage = {
        usedTokens: 18_000,
        maxTokens: 200_000,
        inputTokens: 16_000,
        outputTokens: 2_000,
        updatedAt: "2026-08-29T12:00:01.000Z",
      } as const;

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:provider-usage-reload"),
          title: "Provider usage reload",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });

      const providerTurn = {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:running"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, tokenUsage: initialUsage },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:completed"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, status: "completed", completedAt: now },
      });

      const reloaded = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(reloaded.providerTurns[0]?.tokenUsage, initialUsage);
      assert.strictEqual(reloaded.providerTurns[0]?.status, "completed");

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:replacement"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          ...providerTurn,
          status: "completed",
          completedAt: now,
          tokenUsage: replacementUsage,
        },
      });

      const replaced = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(replaced.providerTurns[0]?.tokenUsage, replacementUsage);
    }),
  );

  it.effect("preserves oversized message history and isolates numeric message IDs", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("large-history-messages");
      const now = yield* DateTime.now;
      const text = "x".repeat(THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes + 10_000);
      const base = {
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        text,
      } as const;
      const userId = TurnItemId.make("large-history-user");
      const assistantId = TurnItemId.make("large-history-assistant");
      for (const item of [
        {
          ...base,
          id: userId,
          ordinal: 2,
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(userId),
          inputIntent: "turn_start",
          attachments: [],
        },
        {
          ...base,
          id: assistantId,
          ordinal: 3,
          type: "assistant_message",
          messageId: MessageId.make(assistantId),
          streaming: false,
        },
      ] as const) {
        yield* store.apply({
          id: EventId.make(`event:${item.id}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: item,
        });
      }
      const cursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: assistantId,
        position: 0,
        inclusive: true,
      });
      const assistantPage = yield* store.getThreadHistoryPage(threadId, cursor);
      assert.deepEqual(
        assistantPage.items.map((row) => row.item.type),
        ["assistant_message"],
      );
      const assistant = assistantPage.items[0]?.item;
      assert.strictEqual(assistant?.type === "assistant_message" && assistant.text, text);
      assert.isNotNull(assistantPage.nextCursor);
      const userPage = yield* store.getThreadHistoryPage(threadId, assistantPage.nextCursor!);
      assert.deepEqual(
        userPage.items.map((row) => row.item.type),
        ["user_message"],
      );
      const user = userPage.items[0]?.item;
      assert.strictEqual(user?.type === "user_message" && user.text, text);

      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.messageId', 42, '$.text', 'bad ID')
        WHERE turn_item_id = ${assistantId}`;
      for (const target of [undefined, userId]) {
        const page = yield* store.getThreadHistoryPage(threadId, cursor, target);
        assert.isFalse(page.items.some((row) => row.sourceItemId === assistantId));
      }
      const snapshot = yield* store.getThreadSnapshot(threadId);
      assert.isFalse(
        snapshot.projection.visibleTurnItems.some((row) => row.sourceItemId === assistantId),
      );
    }),
  );
});
