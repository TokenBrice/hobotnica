import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import { preserveRunRecordedFields } from "@hobotnica/shared/orchestrationV2RunMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "./ProjectionStore.ts";
import {
  driver,
  layerTest,
  modelSelection,
  providerInstanceId,
  queryPlan,
  recordsAt,
  recordsThreadCreated,
  traceSqlStatements,
} from "./ProjectionStore.testkit.ts";
import { isInlineWorkOutput } from "./projection/helpers.ts";
import {
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const threadId = ThreadId.make("thread:hot-paths");
const runId = RunId.make("run:hot-paths");
const nodeId = NodeId.make("node:hot-paths");
const run = runFixture({
  id: runId,
  threadId,
  providerInstanceId,
  modelSelection,
  userMessageId: MessageId.make("message:hot-paths"),
  rootNodeId: nodeId,
  status: "running",
  requestedAt: recordsAt(1),
  startedAt: recordsAt(1),
});
const item = (ordinal: number, status: "completed" | "running" = "completed") =>
  turnItemFixture({
    type: "assistant_message",
    id: TurnItemId.make(`item:${ordinal}`),
    threadId,
    runId,
    nodeId,
    ordinal,
    status,
    messageId: MessageId.make(`message:${ordinal}`),
    text: `Reply ${ordinal}`,
    streaming: false,
    startedAt: recordsAt(1),
    completedAt: recordsAt(1),
    updatedAt: recordsAt(1),
  });
const task = subagentFixture({
  id: nodeId,
  threadId,
  runId,
  parentNodeId: nodeId,
  origin: "app_owned",
  createdBy: "agent",
  driver,
  providerInstanceId,
  prompt: "Task",
  status: "running",
  updatedAt: recordsAt(1),
});

/** One event per writer path, each at its own second. */
const parityEvents = (): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const scope = (second: number, name: string) => ({
    id: `event:parity:${name}`,
    threadId,
    runId,
    occurredAt: recordsAt(second),
  });
  const waveId = "wave:parity";
  const wave = (second: number, name: string) => ({
    ...scope(second, name),
    id: EventId.make(`event:parity:${name}`),
  });
  return [
    testEvents.runCreated({ ...scope(10, "run"), payload: run }),
    testEvents.messageUpdated({
      ...scope(11, "message"),
      payload: messageFixture({
        id: MessageId.make("message:parity"),
        threadId,
        runId,
        role: "assistant",
        text: "Reply",
        createdAt: recordsAt(1),
      }),
    }),
    testEvents.turnItemUpdated({ ...scope(12, "item"), payload: item(1) }),
    {
      ...wave(13, "wave-created"),
      type: "wave.created",
      payload: {
        waveId,
        clientRequestId: "parity",
        fingerprint: "parity",
        maxParallel: 1,
        wakePolicy: "all_settled",
        parentNodeId: nodeId,
        synthesisStartPolicy: "all_settled",
        members: [],
      },
    },
    // Its payload is older than the event that carries it.
    testEvents.providerThreadUpdated({
      ...scope(14, "provider-thread"),
      payload: providerThreadFixture({
        id: ProviderThreadId.make("provider-thread:parity"),
        appThreadId: threadId,
        driver,
        providerInstanceId,
        status: "active",
        createdAt: recordsAt(2),
      }),
    }),
    {
      ...wave(15, "wake-group"),
      type: "wake-group.updated",
      payload: { parentRunId: runId, wakeGroup: "parity", state: "disposed" },
    },
    testEvents.subagentUpdated({ ...scope(16, "subagent"), payload: task }),
    { ...wave(17, "wave-settled"), type: "wave.settled", payload: { waveId } },
    testEvents.runUpdated({
      ...scope(18, "run-done"),
      payload: { ...run, status: "completed", completedAt: recordsAt(18) },
    }),
  ];
};

it.effect("moves a thread's updatedAt identically in SQLite and in memory", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const created = recordsThreadCreated(threadId);
    yield* store.apply(created);
    let memory = ProjectionStore.emptyProjection(created);
    const sql = yield* SqlClient.SqlClient;
    const touched: Array<string> = [];
    for (const event of parityEvents()) {
      const before = memory.thread.updatedAt;
      yield* store.apply(event);
      memory = ProjectionStore.applyToProjection(memory, event);
      const { thread } = yield* store.getThreadRecords(threadId, []);
      assert.deepEqual(thread.updatedAt, memory.thread.updatedAt, event.type);
      const [row] = yield* sql<{ readonly updated_at: string }>`
        SELECT updated_at FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
      assert.equal(row?.updated_at, DateTime.formatIso(memory.thread.updatedAt), event.type);
      if (memory.thread.updatedAt !== before) touched.push(event.type);
    }
    assert.deepEqual(touched, [
      "run.created",
      "message.updated",
      "turn-item.updated",
      "provider-thread.updated",
      "subagent.updated",
      "run.updated",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("merges recorded run fields as the shared rule does, in one small statement", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply(recordsThreadCreated(threadId));
    const recorded = {
      delegatedCompletion: { disposition: "stopped", nextGeneration: 2, delivery: null },
      restartCancelledBackgroundWork: [{ kind: "subagent", label: "Task" }],
      explicitQueue: true,
      // A recorded JSON null is a value, unlike an absent field.
      output: { value: null, submittedAt: DateTime.formatIso(recordsAt(2)) },
      rolledBackAt: recordsAt(2),
      workspace: { status: "unavailable", reason: "Recorded" },
    } satisfies Partial<OrchestrationV2Run>;
    const fields = Object.entries(recorded);
    const pick = (mask: number): Partial<OrchestrationV2Run> =>
      Object.fromEntries(fields.filter((_, index) => (mask & (1 << index)) !== 0));
    const { statements, tracer } = traceSqlStatements();
    let ordinal = 0;
    for (let mask = 0; mask < 1 << fields.length; mask++) {
      for (const nextMask of [0, (1 << fields.length) - 1 - mask]) {
        const id = RunId.make(`run:merge:${mask}:${nextMask}`);
        ordinal++;
        const current: OrchestrationV2Run = { ...run, id, ordinal, ...pick(mask) };
        const next: OrchestrationV2Run = {
          ...run,
          id,
          ordinal,
          ...pick(nextMask),
          completedAt: recordsAt(3),
        };
        for (const [name, payload] of Object.entries({ current, next }))
          yield* store
            .apply(
              testEvents.runUpdated({
                id: `event:merge:${name}:${id}`,
                threadId,
                runId: id,
                occurredAt: recordsAt(3),
                payload,
              }),
            )
            .pipe(Effect.withTracer(tracer));
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_runs WHERE run_id = ${id}`;
        const stored = JSON.parse(row!.payload_json) as Record<string, unknown>;
        const expected = JSON.parse(
          JSON.stringify(preserveRunRecordedFields(current, next)),
        ) as Record<string, unknown>;
        for (const [field] of fields)
          assert.deepEqual(stored[field], expected[field], `${field} ${mask}:${nextMask}`);
      }
    }
    const upserts = statements.filter((statement) =>
      /INSERT INTO "?orchestration_v2_projection_runs/.test(statement),
    );
    assert.isNotEmpty(upserts);
    assert.isBelow(Math.max(...upserts.map((statement) => statement.length)), 5_000);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads settlement, shell index and reply lookups through their indexes", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply(recordsThreadCreated(threadId));
    yield* store.apply(
      testEvents.turnItemUpdated({
        id: "event:plan:item",
        threadId,
        occurredAt: recordsAt(1),
        payload: item(1),
      }),
    );
    const traced = Effect.fnUntraced(function* <A, E>(read: Effect.Effect<A, E>, includes: string) {
      const { statements, tracer } = traceSqlStatements();
      const result = yield* read.pipe(Effect.withTracer(tracer));
      const statement = statements.find((query) => query.includes(includes));
      return { result, plan: yield* queryPlan(statement) };
    });

    const settlement = yield* traced(store.getSettlementCandidates(), "latest_resuming_message_at");
    assert.isFalse(
      settlement.plan.some((detail) => detail === "SCAN t"),
      settlement.plan.join("\n"),
    );

    const reply = yield* traced(
      store.getAssistantMessageItem(threadId, MessageId.make("message:1")),
      "$.messageId",
    );
    assert.equal(reply.result?.id, item(1).id);
    assert.isTrue(
      reply.plan.some((detail) =>
        detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
      ),
      reply.plan.join("\n"),
    );

    const index = yield* traced(store.listActiveShellIndex(), "'paused'");
    assert.isFalse(
      index.plan.some((detail) => detail.includes("CORRELATED") && detail.includes("task")),
      index.plan.join("\n"),
    );
    const task = index.plan.filter((detail) => /\btask\b/.test(detail));
    assert.isAtMost(task.length, 1, index.plan.join("\n"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reports earlier rows past the end alike from a window and from the full index", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply(recordsThreadCreated(threadId));
    for (const ordinal of [1, 2, 3])
      yield* store.apply(
        testEvents.turnItemUpdated({
          id: `event:earlier:${ordinal}`,
          threadId,
          occurredAt: recordsAt(1),
          payload: item(ordinal),
        }),
      );
    const read = Effect.forEach([undefined, ["assistant_message"], ["reasoning"]], (itemTypes) =>
      store
        .getTimelinePage(threadId, {
          limit: 2,
          afterPosition: 50,
          view: "activity",
          ...(itemTypes === undefined ? {} : { itemTypes }),
        })
        .pipe(Effect.map(({ items, hasEarlier, hasMore }) => [items.length, hasEarlier, hasMore])),
    );
    const cold = yield* read;
    // Only the full index answers an attachment filter, and later reads reuse it.
    yield* store.getTimelinePage(threadId, { limit: 1, attachmentId: "none" });
    assert.deepEqual(cold, [
      [0, true, false],
      [0, true, false],
      [0, false, false],
    ]);
    assert.deepEqual(yield* read, cold);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a paused task's parent node in a window that leaves its run out", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply(recordsThreadCreated(threadId));
    for (const [index, name] of ["old", "new"].entries()) {
      const id = RunId.make(`run:paused:${name}`);
      const rootNodeId = NodeId.make(`node:paused:${name}`);
      const scope = { threadId, runId: id, occurredAt: recordsAt(index + 1) };
      yield* store.apply(
        testEvents.runCreated({
          ...scope,
          id: `event:paused:${name}:run`,
          payload: {
            ...run,
            id,
            rootNodeId,
            ordinal: index + 1,
            status: "completed",
            completedAt: recordsAt(2),
          },
        }),
      );
      yield* store.apply(
        testEvents.nodeUpdated({
          ...scope,
          id: `event:paused:${name}:node`,
          payload: {
            id: rootNodeId,
            threadId,
            runId: id,
            rootNodeId,
            parentNodeId: null,
            kind: "root_turn",
            status: "completed",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: recordsAt(1),
            completedAt: recordsAt(2),
          },
        }),
      );
      yield* store.apply(
        testEvents.turnItemUpdated({
          ...scope,
          id: `event:paused:${name}:item`,
          payload: { ...item(index + 1), runId: id, nodeId: rootNodeId },
        }),
      );
    }
    const parentNodeId = NodeId.make("node:paused:old");
    yield* store.apply({
      id: EventId.make("event:paused:task"),
      type: "delegated_task.paused",
      threadId,
      occurredAt: recordsAt(3),
      payload: {
        ...task,
        id: NodeId.make("node:paused:task"),
        runId: RunId.make("run:paused:old"),
        parentNodeId,
        status: "interrupted",
        workState: "paused",
        completedAt: recordsAt(2),
      },
    });
    const { projection } = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
    assert.deepEqual(
      projection.runs.map(({ id }) => String(id)),
      ["run:paused:new"],
    );
    assert.deepEqual(
      projection.subagents.map(({ id }) => String(id)),
      ["node:paused:task"],
    );
    assert.include(
      projection.nodes.map(({ id }) => id),
      parentNodeId,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects a subagent page cursor it did not issue", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply(recordsThreadCreated(threadId));
    for (const index of [1, 2])
      yield* store.apply(
        testEvents.subagentUpdated({
          id: `event:cursor:${index}`,
          threadId,
          occurredAt: recordsAt(index),
          payload: { ...task, id: NodeId.make(`node:task:${index}`), updatedAt: recordsAt(index) },
        }),
      );
    const first = yield* store.listThreadSubagentsPage({ threadId, limit: 1 });
    assert.isNotNull(first.nextCursor);
    const second = yield* store.listThreadSubagentsPage({ threadId, cursor: first.nextCursor! });
    assert.lengthOf(second.subagents, 1);
    for (const cursor of ["", "not base64!", "bm90IGpzb24", "e30"]) {
      const error = yield* store.listThreadSubagentsPage({ threadId, cursor }).pipe(Effect.flip);
      assert.equal(error._tag, "ProjectionStoreInvalidCursorError", cursor);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads settlement candidates past an unreadable run timestamp", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* store.apply(recordsThreadCreated(threadId));
    yield* store.apply(
      testEvents.runCreated({
        id: "event:timestamp:run",
        threadId,
        runId,
        occurredAt: recordsAt(1),
        payload: { ...run, status: "completed", completedAt: recordsAt(2) },
      }),
    );
    yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at = 'not a time'`;
    const [candidate] = yield* store.getSettlementCandidates();
    assert.deepInclude(candidate, { id: threadId, latestRunCompletedAt: null });
    assert.deepEqual(candidate?.latestRunRequestedAt, recordsAt(1));
  }).pipe(Effect.provide(layerTest)),
);

it("calls tool output inline only for the tool that ran, not for text naming one", () => {
  const payload = (value: object) => JSON.stringify({ type: "dynamic_tool", ...value });
  for (const inline of [
    { toolName: "mcp__hobotnica__delegate_task" },
    { toolName: "hobotnica.send_to_user" },
    { toolName: "execute", output: { calls: [{ toolName: "delegate_task" }] } },
    { toolName: "view_image", viewedImagePath: "/repo/shot.png" },
  ])
    assert.isTrue(isInlineWorkOutput(payload(inline)), inline.toolName);
  for (const ordinary of [
    { toolName: "grep", output: 'matched "delegate_task"' },
    { toolName: "read", output: { next: "send_to_user" } },
    { toolName: "read", output: JSON.stringify({ toolName: "delegate_task" }) },
  ])
    assert.isFalse(isInlineWorkOutput(payload(ordinary)), JSON.stringify(ordinary));
});

it.effect(
  "getInactiveThreadStatuses uses the last-executed partial index and skips rolled-back runs",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES
      ('run:inactive:1', ${threadId}, 1, 'codex', 'completed', '2026-10-01T00:00:00Z', '{}'),
      ('run:inactive:2', ${threadId}, 2, 'codex', 'rolled_back', '2026-10-01T00:00:00Z', '{}')`;
      const traced = traceSqlStatements();
      const statuses = yield* store
        .getInactiveThreadStatuses([threadId])
        .pipe(Effect.withTracer(traced.tracer));
      assert.equal(statuses.get(threadId), "completed");
      const query = traced.statements.find((statement) =>
        statement.includes("orchestration_v2_projection_runs_last_executed_idx"),
      );
      assert.isDefined(query);
      const plan = yield* queryPlan(query);
      assert.isTrue(
        plan.some((detail) =>
          detail.includes("orchestration_v2_projection_runs_last_executed_idx"),
        ),
        `Expected partial index in query plan, got:\n${plan.join("\n")}`,
      );
    }).pipe(Effect.provide(layerTest)),
);
