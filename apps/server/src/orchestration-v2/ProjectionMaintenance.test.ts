import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  PlanId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import { toolOutputImages } from "@hobotnica/shared/toolOutput";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as EventSink from "./EventSink.ts";
import * as EventSinkTestkit from "./EventSink.testkit.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import {
  events as testEvents,
  messageFixture,
  subagentFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const database = SqliteTestkit.layerMemoryFreshMigrations;
const eventStoreProvided = EventStoreTestkit.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(Layer.provideMerge(database));
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSinkTestkit.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return threadFixture({
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Turn item compaction",
    providerInstanceId,
    modelSelection,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    createdAt: now,
  });
}

function threadCreated(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  return {
    id: EventId.make("event:turn-item-compaction:thread"),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId,
    occurredAt: now,
    payload: thread,
  } satisfies OrchestrationV2DomainEvent;
}

const itemSpecs = [
  { key: "command", type: "command_execution", ordinal: 10 },
  { key: "reasoning", type: "reasoning", ordinal: 20 },
  { key: "todo", type: "todo_list", ordinal: 30 },
  { key: "commanded", type: "command_execution", ordinal: 40 },
] as const;

function itemEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  spec: (typeof itemSpecs)[number],
  revision: number,
  eventId = `event:turn-item-compaction:${spec.key}:${revision}`,
): OrchestrationV2DomainEvent {
  const id = TurnItemId.make(`turn-item:compaction:${spec.key}`);
  const growing = `${spec.key}:${revision}:` + "x".repeat((revision + 1) * 192);
  const completed = revision === 69;
  const base = {
    id,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: spec.ordinal,
    status: completed ? ("completed" as const) : ("running" as const),
    title: spec.key,
    startedAt: now,
    completedAt: completed ? now : null,
    updatedAt: now,
  };
  let payload: OrchestrationV2TurnItem;
  switch (spec.type) {
    case "command_execution":
      payload = {
        ...base,
        type: "command_execution",
        input: `run ${spec.key}`,
        output: growing,
      };
      break;
    case "reasoning":
      payload = { ...base, type: "reasoning", text: growing, streaming: !completed };
      break;
    case "todo_list":
      payload = {
        ...base,
        type: "todo_list",
        planId: PlanId.make("plan:turn-item-compaction"),
        steps: [{ id: "step", text: growing, status: completed ? "completed" : "running" }],
        explanation: growing,
      };
      break;
  }
  return testEvents.turnItemUpdated({ id: eventId, threadId, occurredAt: now, payload });
}

function subagentEvents(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
  eventSuffix = String(revision),
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const id = NodeId.make("subagent:turn-item-compaction");
  const prompt = revision === 0 ? "Review prompt A. ".repeat(40) : "Review prompt B. ".repeat(40);
  const progress = `Review progress ${revision}`;
  return [
    testEvents.subagentUpdated({
      id: `event:turn-item-compaction:subagent:${eventSuffix}`,
      occurredAt: now,
      payload: subagentFixture({
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:turn-item-compaction-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        nativeTaskRef: {
          driver: providerDriver,
          nativeId: "compaction-review",
          strength: "strong",
        },
        prompt,
        progress,
        title: "Review",
        status: "running",
        startedAt: now,
        updatedAt: now,
      }),
    }),
    testEvents.turnItemUpdated({
      id: `event:turn-item-compaction:subagent-item:${eventSuffix}`,
      occurredAt: now,
      payload: turnItemFixture({
        id: TurnItemId.make("turn-item:compaction:subagent"),
        threadId,
        runId: null,
        nodeId: null,
        ordinal: 50,
        status: "running",
        title: "Review",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: id,
        origin: "provider_native",
        driver: providerDriver,
        providerInstanceId,
        childThreadId: null,
        prompt,
        progress,
        result: null,
      }),
    }),
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
}

const insertRunningRunUpdate = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        'event:prune:run-running', 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', '2026-11-01T00:00:00.000Z', 'server', '{"status":"running"}', '{}', 2
      ) RETURNING sequence
    `,
  );

const remainingEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

it.effect("prunes events the projections cover once the retained window has passed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune");
    yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
    for (const revision of [0, 1, 2]) {
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], revision)] });
    }
    yield* sink.write({ events: subagentEvents(threadId, now, 0) });
    yield* insertRunningRunUpdate(threadId);
    yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[1], 0)] });

    // The first pass only marks the head; nothing is 2 hours old yet.
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    const markedThrough = yield* eventStore.latestSequence();

    // Repeating prompt A borrows it from the anchors written before the mark.
    yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
    yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 3)] });
    const highWater = yield* eventStore.latestSequence();
    const projection = yield* projections.getThreadProjection(threadId);

    yield* TestClock.adjust("119 minutes");
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    yield* TestClock.adjust("1 minute");
    const pages: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const pruned = yield* maintenance.pruneEventStore().pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const compiled = statement.compile();
        if (compiled[0].includes("AS prunable")) pages.push(compiled);
        return Effect.succeed(statement);
      }),
    );
    assert.equal(pruned.deletedEventCount, 4);
    assert.lengthOf(pages, 1);
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${pages[0]![0]}`,
      pages[0]![1],
    );
    assert.include(
      plan.map((row) => row.detail).join("\n"),
      "SEARCH newer USING COVERING INDEX idx_orch_events_stream_version (aggregate_kind=? AND stream_id=?)",
    );

    assert.deepEqual(yield* remainingEventIds(threadId), [
      "event:turn-item-compaction:thread",
      "event:turn-item-compaction:subagent:0",
      "event:turn-item-compaction:subagent-item:0",
      "event:prune:run-running",
      "event:turn-item-compaction:subagent:repeat",
      "event:turn-item-compaction:subagent-item:repeat",
      "event:turn-item-compaction:command:3",
    ]);
    assert.equal(yield* events.prunedThroughSequence, markedThrough);
    assert.equal(yield* eventStore.latestSequence(), highWater);
    assert.equal(yield* eventStore.latestSequence({ threadId }), highWater);
    assert.deepEqual(yield* projections.getThreadProjection(threadId), projection);
    const repeated = yield* eventStore
      .read({ threadId, eventType: "subagent.updated", afterSequence: markedThrough })
      .pipe(Stream.runCollect);
    assert.deepEqual(
      Array.from(repeated, (stored) =>
        stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
      ),
      ["Review prompt A. ".repeat(40)],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the anchor a retained stream head borrows from", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune-head");
    yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
    yield* sink.write({ events: subagentEvents(threadId, now, 0) });
    // The stream's newest row borrows prompt A, so it is kept below the boundary.
    yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
    yield* maintenance.pruneEventStore();
    yield* TestClock.adjust("1 day");
    assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);

    assert.include(
      yield* remainingEventIds(threadId),
      "event:turn-item-compaction:subagent-item:0",
    );
    const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
    const head = Array.from(stored).at(-1)?.event;
    assert.deepEqual(
      head?.type === "turn-item.updated" && head.payload.type === "subagent"
        ? head.payload.prompt
        : null,
      "Review prompt A. ".repeat(40),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["age-based", "streaming"])("keeps an anchor borrowed during %s pruning", (mode) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-race");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      const streamingAnchor = "event:turn-item-compaction:subagent-item:0";
      if (mode === "age-based") {
        yield* maintenance.pruneEventStore();
        yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 0)] });
        yield* TestClock.adjust("1 day");
      } else {
        yield* sink.write({ events: subagentEvents(threadId, now, 1) });
        yield* sql`
          UPDATE orchestration_events SET payload_json = json_set(payload_json, '$.streaming', 1)
          WHERE event_id = ${streamingAnchor}
        `;
      }

      const scanStarted = yield* Deferred.make<void>();
      const releaseScan = yield* Deferred.make<void>();
      let blocked = false;
      const blockFirstScanPage: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        const scan = mode === "age-based" ? "END AS prunable" : "WITH candidates AS MATERIALIZED";
        if (!blocked && query.includes(scan)) {
          blocked = true;
          return Deferred.succeed(scanStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseScan)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const pass = yield* maintenance
        .pruneEventStore()
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, blockFirstScanPage),
          Effect.forkScoped,
        );
      yield* Deferred.await(scanStarted);
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "late") });
      if (mode === "streaming") {
        yield* sql`
          UPDATE orchestration_events SET payload_json = json_set(payload_json, '$.prompt', '',
            '$.promptSequence', (SELECT sequence FROM orchestration_events WHERE event_id = ${streamingAnchor}))
          WHERE event_id = 'event:turn-item-compaction:subagent:late'
        `;
      }
      yield* Deferred.succeed(releaseScan, undefined);
      assert.equal((yield* Fiber.join(pass)).deletedEventCount, 0);

      const late = yield* eventStore
        .read({ threadId, eventType: "subagent.updated" })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        Array.from(late, (stored) =>
          stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
        ),
        [
          "Review prompt A. ".repeat(40),
          ...(mode === "streaming" ? ["Review prompt B. ".repeat(40)] : []),
          "Review prompt A. ".repeat(40),
        ],
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

function messageUpdated(threadId: ThreadId, now: DateTime.Utc, text: string) {
  return {
    id: EventId.make(`event:purge:${threadId}:message`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: messageFixture({
      id: MessageId.make(`message:${threadId}`),
      threadId,
      text,
      createdAt: now,
    }),
  } satisfies OrchestrationV2DomainEvent;
}

const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    Effect.gen(function* () {
      yield* sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make(`event:purge:${thread.id}`) }],
      });
      yield* sink.write({ events: [messageUpdated(thread.id, now, `secret in ${thread.id}`)] });
      yield* sink.write({
        events: [itemEvent(thread.id, now, itemSpecs[0], 0, `event:purge:${thread.id}:item`)],
      });
    }),
  );

const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:purge:${thread.id}:deleted`),
          type: "thread.deleted",
          threadId: thread.id,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    }),
  );

const contentRowCount = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES, (table) =>
      sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${sql(table)}
          WHERE ${ProjectionMaintenance.deletedThreadContentPredicate(sql, table, sql`${threadId}`)}
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

const searchMatches = (text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${`"${text}"`}
    `,
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

it.effect("a deleted thread keeps only its tombstone", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-deleted"), now);
    const live = makeThread(ThreadId.make("thread:purge-live"), now);
    yield* writeThread(deleted, now);
    yield* writeThread(live, now);
    const liveProjection = yield* projections.getThreadProjection(live.id);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 1);
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    yield* sink.write({ events: [itemEvent(deleted.id, now, itemSpecs[3], 69)] });
    const indexed = sql`
      SELECT rowid FROM orchestration_v2_turn_item_search
      WHERE orchestration_v2_turn_item_search MATCH '"Command completed"'
    `;
    assert.lengthOf(yield* indexed, 1);

    yield* sql`
      INSERT INTO orchestration_v2_projection_wake_groups
        (parent_thread_id, parent_run_id, wake_group, state, member_task_ids_json, created_at, updated_at)
      VALUES (${deleted.id}, 'run', 'group', 'settled_delivered', '["task"]', 'now', 'now')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_task_timeouts
        (task_id, parent_thread_id, child_thread_id, budget_ms, remaining_ms, updated_at)
      VALUES ('task', ${deleted.id}, ${live.id}, 1000, 1000, 'now')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_task_timeout_blockers
        (timed_task_id, source_thread_id, blocker_kind, blocker_id)
      VALUES ('task', ${live.id}, 'auth_refresh', 'auth')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_thread_watches
        (watch_id, watcher_thread_id, target_thread_id, target_run_id, state, created_at, updated_at)
      VALUES ('watcher-deleted', ${deleted.id}, ${live.id}, 'run', 'active', 'now', 'now'),
        ('target-active', ${live.id}, ${deleted.id}, 'run', 'active', 'now', 'now'),
        ('target-delivered', ${live.id}, ${deleted.id}, 'run', 'settled_delivered', 'now', 'now'),
        ('unrelated', ${live.id}, 'thread:purge-other', 'run', 'active', 'now', 'now')
    `;

    yield* deleteThread(deleted, now);
    assert.isAbove(yield* maintenance.purgeDeletedThread(deleted.id), 0);

    assert.deepEqual(
      yield* sql`
      SELECT 1 FROM orchestration_v2_projection_task_timeout_blockers WHERE timed_task_id = 'task'
    `,
      [],
    );
    // A live watcher keeps its watches when their target goes away.
    assert.deepEqual(
      yield* sql`SELECT watch_id, state FROM orchestration_v2_thread_watches ORDER BY watch_id`,
      [
        { watch_id: "target-active", state: "active" },
        { watch_id: "target-delivered", state: "settled_delivered" },
        { watch_id: "unrelated", state: "active" },
      ],
    );
    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 0);
    assert.deepEqual(yield* indexed, []);
    assert.deepEqual(yield* remainingEventIds(deleted.id), [
      "event:purge:thread:purge-deleted",
      "event:purge:thread:purge-deleted:deleted",
    ]);
    const tombstone = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly deleted_at: string | null; readonly title: string }>`
        SELECT deleted_at, title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${deleted.id}
      `,
    );
    assert.isNotNull(tombstone[0]?.deleted_at ?? null);
    assert.equal(tombstone[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
    const leaked = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events
            WHERE stream_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          + (SELECT COUNT(*) FROM orchestration_v2_projection_threads
            WHERE thread_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          AS count
      `,
    );
    assert.equal(leaked[0]?.count, 0);
    assert.deepEqual(yield* projections.getThreadProjection(live.id), liveProjection);
    assert.equal(yield* maintenance.purgeDeletedThread(deleted.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("purges a deleted thread before migration 020 adds thread watches", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-unmigrated"), now);
    yield* writeThread(deleted, now);
    yield* sql`
      INSERT INTO orchestration_v2_projection_wake_groups
        (parent_thread_id, parent_run_id, wake_group, state, member_task_ids_json, created_at, updated_at)
      VALUES (${deleted.id}, 'run', 'group', 'settled_delivered', '["task"]', 'now', 'now')
    `;
    yield* deleteThread(deleted, now);
    yield* sql`DROP TABLE orchestration_v2_thread_watches`;

    assert.isAbove((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
    assert.deepEqual(yield* sql`SELECT 1 FROM orchestration_v2_projection_wake_groups`, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted run-fork source stays until its last live fork is deleted", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const source = makeThread(ThreadId.make("thread:purge-source"), now);
    const fork: OrchestrationV2AppThread = {
      ...makeThread(ThreadId.make("thread:purge-fork"), now),
      forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:purge-source") },
    };
    yield* writeThread(source, now);
    yield* writeThread(fork, now);

    yield* deleteThread(source, now);
    assert.equal(yield* maintenance.purgeDeletedThread(source.id), 0);
    assert.isAbove(yield* contentRowCount(source.id), 0);

    yield* deleteThread(fork, now);
    yield* maintenance.purgeDeletedThread(fork.id);
    assert.equal(yield* contentRowCount(source.id), 0);
    assert.equal(yield* contentRowCount(fork.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the maintenance pass purges threads deleted before purging existed", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-backfill"), now);
    // Renamed to the placeholder before deletion; its first title is still on record.
    const renamed = makeThread(ThreadId.make("thread:purge-renamed"), now);
    yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
      sink.write({
        events: [{ ...threadCreated(renamed, now), id: EventId.make("event:purge:renamed") }],
      }),
    );
    yield* deleteThread({ ...renamed, title: ProjectionMaintenance.DELETED_THREAD_TITLE }, now);
    yield* writeThread(deleted, now);
    yield* deleteThread(deleted, now);
    // A late transcript import leaves a content event as the stream head.
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [itemEvent(deleted.id, now, itemSpecs[1], 0, "event:purge:late-item")],
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        'effect:purge-backfill', 'command:purge-backfill', ${deleted.id}, 'preview.cleanup',
        '{"type":"preview.cleanup"}', 'pending', '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
      )
    `;

    // An earlier effect still reads the thread, so the pass waits for it.
    yield* maintenance.pruneEventStore();
    assert.isAbove(yield* contentRowCount(deleted.id), 0);
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;

    assert.isAbove((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
    const stream = yield* EventStore.EventStoreV2.pipe(
      Effect.flatMap((store) => store.read({ threadId: deleted.id }).pipe(Stream.runCollect)),
    );
    assert.deepEqual(
      Array.from(stream, (stored) => stored.event.type),
      ["thread.created", "thread.deleted", "thread.deleted"],
    );
    const leaked = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE stream_id = ${deleted.id}
        AND (payload_json LIKE '%reasoning:0%' OR payload_json LIKE ${`%${deleted.title}%`})
    `;
    assert.equal(leaked[0]?.count, 0);
    const renamedLeaks = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE stream_id = ${renamed.id} AND payload_json LIKE ${`%${renamed.title}%`}
    `;
    assert.equal(renamedLeaks[0]?.count, 0);
    assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted thread's leftover settled request is purged", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const thread = {
      ...makeThread(ThreadId.make("thread:purge-placeholder"), now),
      title: ProjectionMaintenance.DELETED_THREAD_TITLE,
    };
    yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
      sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make("event:purge:placeholder") }],
      }),
    );
    // A rename in between left its private title in a settled request.
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        'effect:purge-placeholder', 'command:purge-placeholder', ${thread.id},
        'provider-session.apply-thread-title',
        '{"type":"provider-session.apply-thread-title","title":"private rename"}', 'succeeded',
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
      )
    `;
    yield* deleteThread(thread, now);

    // The sweep alone finds the leftover request too.
    yield* maintenance.pruneEventStore();
    assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);

    // A pass interrupted after the content rows went still leaves a content event.
    yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
      sink.write({ events: [itemEvent(thread.id, now, itemSpecs[0], 0, "event:purge:stray")] }),
    );
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${thread.id}`;
    yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${thread.id}`;
    yield* maintenance.pruneEventStore();
    // It is the stream head, so its row stays as the tombstone.
    assert.deepEqual(
      yield* sql`SELECT event_type FROM orchestration_events WHERE event_id = 'event:purge:stray'`,
      [{ event_type: "thread.deleted" }],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted purge leaves a stream that still decodes", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:purge-interrupted"), now);
    yield* sink.write({ events: [{ ...threadCreated(thread, now), id: EventId.make("event:i") }] });
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "anchor") });
    yield* deleteThread(thread, now);
    // A late update borrows the anchor's prompt and becomes the stream head.
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "borrower") });

    const failAfterEvents: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("DELETE FROM orchestration_v2_effect_outbox")
        ? Effect.die("interrupted")
        : Effect.succeed(statement);
    const exit = yield* maintenance
      .purgeDeletedThread(thread.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
    assert.isTrue(exit._tag === "Failure");

    const stream = yield* eventStore.read({ threadId: thread.id }).pipe(Stream.runCollect);
    assert.equal(Array.from(stream).at(-1)?.event.type, "thread.deleted");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "sweeps superseded streaming snapshots and preserves prompt anchors around malformed references",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:straggler-streaming");
      const msgId = MessageId.make("msg:straggler");
      const anchoredPrompt = "Prompt borrowed from straggler anchor";

      let version = 0;
      const insertRaw = (eventId: string, eventType: string, payload: object | string) =>
        sql<{ readonly sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${eventId}, 'thread', ${threadId}, ${version++}, ${eventType},
            ${nowIso}, 'provider', ${typeof payload === "string" ? payload : JSON.stringify(payload)}, '{}', 2
          ) RETURNING sequence
        `.pipe(Effect.map((rows) => rows[0]!.sequence));

      let anchorSequence = 0;
      for (let i = 0; i < 50; i += 1) {
        yield* insertRaw(`event:unsuperseded:${i}`, "message.updated", {
          id: `message:unsuperseded:${i}`,
          streaming: true,
        });
      }
      for (let i = 0; i < 10; i += 1) {
        const seq = yield* insertRaw(`event:straggler:${i}`, "message.updated", {
          createdBy: "agent",
          creationSource: "provider",
          id: msgId,
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text: `partial-${i}`,
          attachments: [],
          streaming: true,
          ...(i === 3 ? { prompt: anchoredPrompt } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        if (i === 3) anchorSequence = seq;
      }
      yield* insertRaw("event:straggler:borrower", "subagent.updated", {
        id: NodeId.make("subagent:straggler-borrower"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:straggler-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "",
        promptSequence: anchorSequence,
        title: "Worker",
        model: null,
        status: "running",
        result: null,
        startedAt: nowIso,
        completedAt: null,
        updatedAt: nowIso,
      });
      const finalSequence = yield* insertRaw("event:straggler:final", "message.updated", {
        createdBy: "agent",
        creationSource: "provider",
        id: msgId,
        threadId,
        runId: null,
        nodeId: null,
        role: "assistant",
        text: "final text",
        attachments: [],
        streaming: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      yield* insertRaw("event:straggler:broken", "subagent.updated", "{broken");

      const lookups: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      let appended = false;
      const appendBroken = Effect.gen(function* () {
        if (appended) return;
        appended = true;
        yield* insertRaw("event:straggler:appended-broken", "subagent.updated", "{broken").pipe(
          Effect.orDie,
        );
      });
      const summary = yield* maintenance.pruneEventStore(appendBroken).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const compiled = statement.compile();
          if (compiled[0].includes("WITH candidates AS MATERIALIZED")) lookups.push(compiled);
          return Effect.succeed(statement);
        }),
      );
      assert.equal(summary.deletedEventCount, 9);
      assert.lengthOf(lookups, 2);
      for (const [query, params] of lookups) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${query}`,
          params,
        );
        const details = plan.map((row) => row.detail).join("\n");
        assert.match(
          details,
          /SEARCH orchestration_events USING (?:COVERING )?INDEX orchestration_events_streaming_sweep_idx/,
        );
        assert.match(
          details,
          /SEARCH newer USING (?:COVERING )?INDEX orchestration_events_snapshot_revisions_idx/,
        );
      }
      const retainedEventIds = yield* remainingEventIds(threadId);
      assert.lengthOf(retainedEventIds, 55);
      assert.deepEqual(retainedEventIds.slice(50), [
        "event:straggler:3",
        "event:straggler:borrower",
        "event:straggler:final",
        "event:straggler:broken",
        "event:straggler:appended-broken",
      ]);

      const subagents = yield* eventStore
        .read({ threadId, eventType: "subagent.updated", throughSequence: finalSequence })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        Array.from(subagents, (entry) =>
          entry.event.type === "subagent.updated" ? entry.event.payload.prompt : null,
        ),
        [anchoredPrompt],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compacts settled >24h subagent tool outputs and prompts while preserving final answers and metadata",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const oldSettledAt = DateTime.add(DateTime.subtract(now, { hours: 24 }), { seconds: 1 });
      const recentSettledAt = DateTime.subtract(now, { hours: 12 });

      const parentId = ThreadId.make("thread:compact-parent");
      const oldChildId = ThreadId.make("thread:compact-child-old");
      const recentChildId = ThreadId.make("thread:compact-child-recent");

      const parentThread: OrchestrationV2AppThread = {
        ...makeThread(parentId, oldSettledAt),
        settledAt: oldSettledAt,
      };
      const oldChildThread: OrchestrationV2AppThread = {
        ...makeThread(oldChildId, oldSettledAt),
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        settledAt: oldSettledAt,
      };
      const recentChildThread: OrchestrationV2AppThread = {
        ...makeThread(recentChildId, recentSettledAt),
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        settledAt: recentSettledAt,
      };

      const bigCmdOutput = `START_OLD\n${"line\n".repeat(4_000)}END_TAIL_SIGNAL\n`;
      const bigReasoning = "R".repeat(20 * 1024);
      const bigFinalAnswer = `Final comprehensive answer: ${"A".repeat(16 * 1024)}`;
      const bigSubagentPrompt = `Detailed delegation prompt: ${"P".repeat(10 * 1024)}`;
      const preservedSubagentResult = `Full subagent summary: ${"S".repeat(10 * 1024)}`;
      const htmlRender = {
        attachmentId: "att:settled-html",
        title: "Settled Chart",
        height: 400,
      };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const imagePath = yield* path.fromFileUrl(
        new URL("../../../desktop/icons/128x128.png", import.meta.url),
      );
      const image = Buffer.from(yield* fs.readFile(imagePath)).toString("base64");

      const makeChildEvents = (
        thread: OrchestrationV2AppThread,
        prefix: string,
      ): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const msgId = MessageId.make(`msg:${prefix}:answer`);
        return [
          testEvents.threadCreated({
            id: `event:${prefix}:created`,
            threadId: thread.id,
            providerInstanceId,
            occurredAt: thread.createdAt,
            payload: thread,
          }),
          testEvents.turnItemUpdated({
            id: `event:${prefix}:cmd`,
            occurredAt: thread.createdAt,
            payload: turnItemFixture({
              id: TurnItemId.make(`item:${prefix}:cmd`),
              threadId: thread.id,
              runId: null,
              nodeId: null,
              ordinal: 1,
              status: "completed",
              title: "cmd",
              startedAt: thread.createdAt,
              completedAt: thread.createdAt,
              updatedAt: thread.createdAt,
              type: "command_execution",
              input: "npm test",
              output: bigCmdOutput,
            }),
          }),
          testEvents.turnItemUpdated({
            id: `event:${prefix}:tool`,
            occurredAt: thread.createdAt,
            payload: turnItemFixture({
              id: TurnItemId.make(`item:${prefix}:tool`),
              threadId: thread.id,
              runId: null,
              nodeId: null,
              ordinal: 2,
              status: "completed",
              title: "html_render",
              startedAt: thread.createdAt,
              completedAt: thread.createdAt,
              updatedAt: thread.createdAt,
              type: "dynamic_tool",
              toolName: "html_render",
              viewedImagePath: "/tmp/settled-shot.png",
              input: { title: "Settled Chart" },
              output: {
                htmlRender,
                viewedImagePath: "/tmp/settled-shot.png",
                sentMessage: "Rendered chart cleanly",
                content: [
                  { type: "image", mimeType: "image/png", data: image },
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: image },
                  },
                ],
                bigBlob: "B".repeat(24 * 1024),
              },
            }),
          }),
          testEvents.turnItemUpdated({
            id: `event:${prefix}:reasoning`,
            occurredAt: thread.createdAt,
            payload: turnItemFixture({
              id: TurnItemId.make(`item:${prefix}:reasoning`),
              threadId: thread.id,
              runId: null,
              nodeId: null,
              ordinal: 3,
              status: "completed",
              startedAt: thread.createdAt,
              completedAt: thread.createdAt,
              updatedAt: thread.createdAt,
              type: "reasoning",
              text: bigReasoning,
              streaming: false,
            }),
          }),
          testEvents.messageUpdated({
            id: `event:${prefix}:assistant-msg`,
            occurredAt: thread.createdAt,
            payload: messageFixture({
              createdBy: "agent",
              creationSource: "provider",
              id: msgId,
              threadId: thread.id,
              role: "assistant",
              text: bigFinalAnswer,
              createdAt: thread.createdAt,
            }),
          }),
          testEvents.turnItemUpdated({
            id: `event:${prefix}:assistant-item`,
            occurredAt: thread.createdAt,
            payload: turnItemFixture({
              id: TurnItemId.make(`item:${prefix}:assistant`),
              threadId: thread.id,
              runId: null,
              nodeId: null,
              ordinal: 4,
              status: "completed",
              startedAt: thread.createdAt,
              completedAt: thread.createdAt,
              updatedAt: thread.createdAt,
              type: "assistant_message",
              messageId: msgId,
              text: bigFinalAnswer,
              streaming: false,
            }),
          }),
        ];
      };

      yield* sink.write({
        events: [
          ...makeChildEvents(parentThread, "parent"),
          ...makeChildEvents(oldChildThread, "old"),
          ...makeChildEvents(recentChildThread, "recent"),
          testEvents.subagentUpdated({
            id: "event:compact:subagent-old",
            occurredAt: oldSettledAt,
            payload: subagentFixture({
              id: NodeId.make("subagent:old"),
              threadId: parentId,
              runId: null,
              parentNodeId: NodeId.make("node:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              childThreadId: oldChildId,
              prompt: bigSubagentPrompt,
              title: "Old worker",
              model: "gpt-5.4",
              status: "completed",
              result: preservedSubagentResult,
              startedAt: oldSettledAt,
              completedAt: oldSettledAt,
              updatedAt: oldSettledAt,
            }),
          }),
          testEvents.subagentUpdated({
            id: "event:compact:subagent-recent",
            occurredAt: recentSettledAt,
            payload: subagentFixture({
              id: NodeId.make("subagent:recent"),
              threadId: parentId,
              runId: null,
              parentNodeId: NodeId.make("node:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              childThreadId: recentChildId,
              prompt: bigSubagentPrompt,
              title: "Recent worker",
              model: "gpt-5.4",
              status: "completed",
              result: preservedSubagentResult,
              startedAt: recentSettledAt,
              completedAt: recentSettledAt,
              updatedAt: recentSettledAt,
            }),
          }),
        ],
      });

      const originalTool = yield* projections.getTurnItem({
        threadId: oldChildId,
        itemId: TurnItemId.make("item:old:tool"),
      });
      assert.deepEqual(
        toolOutputImages(originalTool?.type === "dynamic_tool" ? originalTool.output : null).map(
          ({ data }) => data,
        ),
        [image, image],
      );
      assert.equal((yield* maintenance.pruneEventStore()).compactedRowCount, 0);
      yield* TestClock.adjust("2 seconds");
      const firstPass = yield* maintenance.pruneEventStore();
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(
        yield* sql`
        SELECT items.extended_search_text
        FROM orchestration_v2_turn_item_search
        JOIN orchestration_v2_projection_turn_items AS items
          ON items.rowid = orchestration_v2_turn_item_search.rowid
        WHERE orchestration_v2_turn_item_search MATCH '"command completed"'
          AND items.turn_item_id = 'item:old:cmd'
      `,
        [{ extended_search_text: "Command completed" }],
      );
      assert.equal(firstPass.compactedRowCount, 4); // cmd + tool + reasoning on old child + old subagent prompt

      // Old settled subagent: tool outputs & reasoning <= 8 KiB, final answer 100% preserved.
      const oldProjection = yield* projections.getThreadProjection(oldChildId);
      const oldCmd = oldProjection.turnItems.find((item) => item.type === "command_execution");
      assert.isDefined(oldCmd);
      if (oldCmd?.type === "command_execution") {
        assert.isAtMost(Buffer.byteLength(oldCmd.output ?? "", "utf8"), 8 * 1024);
        assert.isTrue(oldCmd.output?.endsWith("END_TAIL_SIGNAL\n"));
      }
      const oldTool = oldProjection.turnItems.find((item) => item.type === "dynamic_tool");
      assert.isDefined(oldTool);
      if (oldTool?.type === "dynamic_tool") {
        assert.isAtMost(Buffer.byteLength(JSON.stringify(oldTool.output), "utf8"), 8 * 1024);
        const output = oldTool.output as Record<string, unknown>;
        assert.deepEqual(output.htmlRender, htmlRender);
        assert.equal(output.viewedImagePath, "/tmp/settled-shot.png");
        assert.equal(output.sentMessage, "Rendered chart cleanly");
        assert.deepEqual(toolOutputImages(output), [
          { mimeType: "image/png" },
          { mimeType: "image/png" },
        ]);
        assert.lengthOf(
          (output.content as ReadonlyArray<{ imageUnavailable?: boolean }>).filter(
            (block) => block.imageUnavailable === true,
          ),
          2,
        );
      }
      const oldReasoning = oldProjection.turnItems.find((item) => item.type === "reasoning");
      assert.isDefined(oldReasoning);
      if (oldReasoning?.type === "reasoning") {
        assert.isAtMost(Buffer.byteLength(oldReasoning.text, "utf8"), 8 * 1024);
      }
      const oldAnswerItem = oldProjection.turnItems.find(
        (item) => item.type === "assistant_message",
      );
      assert.isDefined(oldAnswerItem);
      if (oldAnswerItem?.type === "assistant_message") {
        assert.equal(oldAnswerItem.text, bigFinalAnswer);
      }
      assert.equal(oldProjection.messages[0]?.text, bigFinalAnswer);

      // Parent subagent table: old prompt <= 2 KiB, result & metadata intact; recent prompt untouched.
      const parentProjection = yield* projections.getThreadProjection(parentId);
      const oldSub = parentProjection.subagents.find((s) => s.childThreadId === oldChildId);
      const recentSub = parentProjection.subagents.find((s) => s.childThreadId === recentChildId);
      assert.isDefined(oldSub);
      assert.isDefined(recentSub);
      assert.isAtMost(Buffer.byteLength(oldSub!.prompt, "utf8"), 2 * 1024);
      assert.equal(oldSub!.result, preservedSubagentResult);
      assert.equal(oldSub!.title, "Old worker");
      assert.equal(recentSub!.prompt, bigSubagentPrompt);

      // Root thread and <24h settled subagent thread must NOT have their tool outputs compacted.
      const parentCmd = parentProjection.turnItems.find(
        (item) => item.type === "command_execution",
      );
      if (parentCmd?.type === "command_execution") {
        assert.equal(parentCmd.output, bigCmdOutput);
      }
      const recentProjection = yield* projections.getThreadProjection(recentChildId);
      const recentCmd = recentProjection.turnItems.find(
        (item) => item.type === "command_execution",
      );
      if (recentCmd?.type === "command_execution") {
        assert.equal(recentCmd.output, bigCmdOutput);
      }

      // Second pass is idempotent.
      const secondPass = yield* maintenance.pruneEventStore();
      assert.equal(secondPass.compactedRowCount, 0);
    }).pipe(Effect.provide(Layer.merge(layerTest, NodeServices.layer))),
);

it.effect(
  "guards settled-subagent compaction with CAS and transactional settled re-verification against concurrent updates and reopens",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const parentId = ThreadId.make("thread:cas-parent");
        const casChildId = ThreadId.make("thread:cas-child-update");
        const reopenChildId = ThreadId.make("thread:cas-child-reopen");

        const pauseCasTx = yield* Deferred.make<void>();
        const releaseCasTx = yield* Deferred.make<void>();
        const pauseReopenTx = yield* Deferred.make<void>();
        const releaseReopenTx = yield* Deferred.make<void>();
        let lastReadThreadId: string | undefined;
        let pausedCas = false;
        let pausedReopen = false;

        const baseSql = yield* SqlClient.SqlClient;
        const interceptedSql: SqlClient.SqlClient = new Proxy(baseSql, {
          get(target, prop) {
            if (prop === "withTransaction") {
              return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                Effect.gen(function* () {
                  if (lastReadThreadId === casChildId && !pausedCas) {
                    pausedCas = true;
                    yield* Deferred.succeed(pauseCasTx, undefined);
                    yield* Deferred.await(releaseCasTx);
                  } else if (lastReadThreadId === reopenChildId && !pausedReopen) {
                    pausedReopen = true;
                    yield* Deferred.succeed(pauseReopenTx, undefined);
                    yield* Deferred.await(releaseReopenTx);
                  }
                  return yield* target.withTransaction(effect);
                });
            }
            return Reflect.get(target, prop, target);
          },
        });
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2.pipe(
          Effect.provide(
            Layer.fresh(ProjectionMaintenance.layer).pipe(
              Layer.provide(Layer.succeed(SqlClient.SqlClient, interceptedSql)),
            ),
          ),
        );

        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const oldSettledAt = DateTime.subtract(now, { hours: 30 });

        const makeChild = (id: ThreadId): OrchestrationV2AppThread => ({
          ...makeThread(id, oldSettledAt),
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
          settledAt: oldSettledAt,
        });

        const casChild = makeChild(casChildId);
        const reopenChild = makeChild(reopenChildId);
        const bigOutput = `OLD_PREFIX\n${"line\n".repeat(4_000)}TAIL_V1\n`;
        const concurrentOutput = `CONCURRENT_V2\n${"fresh\n".repeat(3_000)}TAIL_V2\n`;
        const bigPrompt = `Original prompt ${"P".repeat(6_000)}`;

        const casItemId = TurnItemId.make("item:cas:cmd");
        const reopenItemId = TurnItemId.make("item:reopen:cmd");

        yield* sink.write({
          events: [
            testEvents.threadCreated({
              id: "event:cas:parent",
              threadId: parentId,
              providerInstanceId,
              occurredAt: oldSettledAt,
              payload: makeThread(parentId, oldSettledAt),
            }),
            testEvents.threadCreated({
              id: "event:cas:child1",
              threadId: casChildId,
              providerInstanceId,
              occurredAt: oldSettledAt,
              payload: casChild,
            }),
            testEvents.threadCreated({
              id: "event:cas:child2",
              threadId: reopenChildId,
              providerInstanceId,
              occurredAt: oldSettledAt,
              payload: reopenChild,
            }),
            testEvents.turnItemUpdated({
              id: "event:cas:item1",
              occurredAt: oldSettledAt,
              payload: turnItemFixture({
                id: casItemId,
                threadId: casChildId,
                runId: null,
                nodeId: null,
                ordinal: 1,
                status: "completed",
                title: "cmd",
                startedAt: oldSettledAt,
                completedAt: oldSettledAt,
                updatedAt: oldSettledAt,
                type: "command_execution",
                input: "vp test",
                output: bigOutput,
              }),
            }),
            testEvents.turnItemUpdated({
              id: "event:cas:item2",
              occurredAt: oldSettledAt,
              payload: turnItemFixture({
                id: reopenItemId,
                threadId: reopenChildId,
                runId: null,
                nodeId: null,
                ordinal: 1,
                status: "completed",
                title: "cmd",
                startedAt: oldSettledAt,
                completedAt: oldSettledAt,
                updatedAt: oldSettledAt,
                type: "command_execution",
                input: "vp test",
                output: bigOutput,
              }),
            }),
            testEvents.subagentUpdated({
              id: "event:cas:sub-reopen",
              occurredAt: oldSettledAt,
              payload: subagentFixture({
                id: NodeId.make("subagent:cas-reopen"),
                threadId: parentId,
                runId: null,
                parentNodeId: NodeId.make("node:parent"),
                origin: "app_owned",
                createdBy: "agent",
                driver: providerDriver,
                providerInstanceId,
                childThreadId: reopenChildId,
                prompt: bigPrompt,
                title: "Reopened worker",
                model: "gpt-5.4",
                status: "completed",
                result: "done",
                startedAt: oldSettledAt,
                completedAt: oldSettledAt,
                updatedAt: oldSettledAt,
              }),
            }),
          ],
        });

        const observeCompactionRead: Statement.Transformer = (statement) => {
          const [query, params] = statement.compile();
          if (query.includes("SELECT turn_item_id, type, payload_json")) {
            lastReadThreadId = typeof params[0] === "string" ? params[0] : undefined;
          }
          return Effect.succeed(statement);
        };

        const passFiber = yield* maintenance.pruneEventStore().pipe(
          Effect.provideService(Statement.CurrentTransformer, observeCompactionRead),
          Effect.onExit(() =>
            Deferred.succeed(pauseCasTx, undefined).pipe(
              Effect.andThen(Deferred.succeed(pauseReopenTx, undefined)),
              Effect.asVoid,
            ),
          ),
          Effect.forkScoped,
        );

        // Handle each pause regardless of thread iteration order.
        const handleCas = Deferred.await(pauseCasTx).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (!pausedCas) return;
              yield* sink.write({
                events: [
                  testEvents.turnItemUpdated({
                    id: "event:cas:concurrent-item1",
                    occurredAt: now,
                    payload: turnItemFixture({
                      id: casItemId,
                      threadId: casChildId,
                      runId: null,
                      nodeId: null,
                      ordinal: 1,
                      status: "completed",
                      title: "cmd",
                      startedAt: oldSettledAt,
                      completedAt: now,
                      updatedAt: now,
                      type: "command_execution",
                      input: "vp test",
                      output: concurrentOutput,
                    }),
                  }),
                ],
              });
              yield* Deferred.succeed(releaseCasTx, undefined);
            }),
          ),
        );
        const handleReopen = Deferred.await(pauseReopenTx).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (!pausedReopen) return;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("event:cas:reopen-child2"),
                    type: "thread.metadata-updated",
                    threadId: reopenChildId,
                    providerInstanceId,
                    occurredAt: now,
                    payload: { ...reopenChild, settledAt: null, updatedAt: now },
                  },
                ],
              });
              yield* Deferred.succeed(releaseReopenTx, undefined);
            }),
          ),
        );

        yield* Effect.all([handleCas, handleReopen], { concurrency: "unbounded" });
        const result = yield* Fiber.join(passFiber);

        assert.isTrue(
          pausedCas,
          `expected CAS write tx interception to run (lastRead=${String(lastReadThreadId)}, pausedReopen=${String(pausedReopen)}, result=${JSON.stringify(result)})`,
        );
        assert.isTrue(pausedReopen, "expected reopen write tx interception to run");

        // Neither the concurrently-updated row nor the reopened thread (or its subagent prompt) was overwritten!
        assert.equal(result.compactedRowCount, 0);

        const casProjection = yield* projections.getThreadProjection(casChildId);
        const casItem = casProjection.turnItems.find((i) => i.id === casItemId);
        assert.isDefined(casItem);
        if (casItem?.type === "command_execution") {
          assert.equal(casItem.output, concurrentOutput);
        }

        const reopenProjection = yield* projections.getThreadProjection(reopenChildId);
        const reopenItem = reopenProjection.turnItems.find((i) => i.id === reopenItemId);
        assert.isDefined(reopenItem);
        if (reopenItem?.type === "command_execution") {
          assert.equal(reopenItem.output, bigOutput);
        }

        const parentProjection = yield* projections.getThreadProjection(parentId);
        const reopenSub = parentProjection.subagents.find((s) => s.childThreadId === reopenChildId);
        assert.equal(reopenSub?.prompt, bigPrompt);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          stores,
          OrchestrationEventStore.layer.pipe(Layer.provide(database)),
          EventSinkTestkit.layer.pipe(Layer.provide(stores)),
        ),
      ),
    ),
);

it.effect("batches idle archive checks without skipping oversized output in the last batch", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-archive-" });
    const disk = SqlitePersistence.layerFromPath(path.join(dir, "archive.sqlite"));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const settled = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 30 }));
      yield* sql`
        WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM ids WHERE i < 260)
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, created_at, updated_at, payload_json)
        SELECT printf('child-%03d',i), 'project', 'Child', ${settled}, ${settled},
          json_object('settledAt', ${settled},
            'lineage', json_object('relationshipToParent', 'subagent', 'parentThreadId', 'parent'))
        FROM ids
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        SELECT thread_id, thread_id, 1, 'command_execution', 'completed', ${settled},
          json_object('type', 'command_execution', 'output',
            CASE WHEN thread_id <= 'child-129' OR thread_id = 'child-260' THEN ${"x".repeat(16_384)} ELSE 'ok' END)
        FROM orchestration_v2_projection_threads
      `;
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let pages = 0;
      const pass = yield* maintenance
        .pruneEventStore(
          Effect.gen(function* () {
            if (++pages !== 1) return;
            yield* Deferred.succeed(paused, undefined);
            yield* Deferred.await(resume);
          }),
        )
        .pipe(
          Effect.onExit(() => Deferred.succeed(paused, undefined)),
          Effect.forkScoped,
        );
      yield* Deferred.await(paused);
      const [foreground] = yield* sql<{ readonly output: string }>`
        SELECT json_extract(payload_json, '$.output') AS output
        FROM orchestration_v2_projection_turn_items WHERE thread_id = 'child-259'
      `;
      assert.equal(foreground?.output, "ok");
      yield* Deferred.succeed(resume, undefined);
      assert.equal((yield* Fiber.join(pass)).compactedRowCount, 130);
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        SELECT 'tool-' || thread_id, thread_id, 2, 'dynamic_tool', 'completed', ${settled},
          json_object('input', json_array(${"a".repeat(4096)}), 'output', json_object('text', ${"b".repeat(4096)}))
        FROM orchestration_v2_projection_threads
      `;
      let statements = 0;
      let yields = 0;
      const idle = yield* maintenance
        .pruneEventStore(
          Effect.sync(() => {
            yields++;
          }),
        )
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements++;
            return Effect.succeed(statement);
          }),
        );
      assert.equal(idle.compactedRowCount, 0);
      assert.isBelow(statements, 30);
      assert.isAtLeast(yields, 3);
    }).pipe(Effect.provide(ProjectionMaintenance.layer.pipe(Layer.provideMerge(disk))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an unreadable thread defers purging deleted ones but not the rest of the pass", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-deferred"), now);
    const unreadable = makeThread(ThreadId.make("thread:purge-unreadable"), now);
    yield* writeThread(deleted, now);
    yield* writeThread(unreadable, now);
    yield* deleteThread(deleted, now);
    const [stored] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_threads
      WHERE thread_id = ${unreadable.id}`;
    const setPayload = (payload: string) => sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
      WHERE thread_id = ${unreadable.id}`;
    yield* setPayload("{not json");

    // It might be a fork that still shows the deleted thread's history.
    assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
    assert.equal(yield* maintenance.purgeDeletedThread(deleted.id), 0);
    assert.isAbove(yield* contentRowCount(deleted.id), 0);

    yield* setPayload(stored!.payload_json);
    assert.isAbove((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.isAbove(yield* contentRowCount(unreadable.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "purges command receipts for deleted threads and batch-prunes settled receipts older than 7 days",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* TestClock.setTime(Date.parse("2026-09-10T12:00:00.000Z"));
      const now = yield* DateTime.now;
      const deleted = makeThread(ThreadId.make("thread:receipts-deleted"), now);
      const live = makeThread(ThreadId.make("thread:receipts-live"), now);
      yield* writeThread(deleted, now);
      yield* writeThread(live, now);

      const recentAt = DateTime.formatIso(now);
      const oldAt = DateTime.formatIso(DateTime.subtract(now, { days: 8 }));
      const boundaryRecentAt = DateTime.formatIso(DateTime.subtract(now, { days: 6, hours: 23 }));

      const insertReceipt = (
        commandId: string,
        aggregateKind: "thread" | "project",
        aggregateId: string,
        acceptedAt: string,
        status: "accepted" | "rejected",
        error: string | null = null,
      ) => sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, command_type,
          accepted_at, result_sequence, status, error
        )
        VALUES (
          ${commandId}, ${aggregateKind}, ${aggregateId}, 'thread.turn.start',
          ${acceptedAt}, 1, ${status}, ${error}
        )
      `;

      // Recent receipt on a deleted thread: must be purged immediately when the thread is purged.
      yield* insertReceipt(
        "cmd:deleted:recent",
        "thread",
        deleted.id,
        recentAt,
        "rejected",
        "sensitive rejection detail",
      );
      // Receipts >7d on a live thread and project: must be batch-pruned (>50 to exercise batching).
      for (let i = 0; i < 65; i++) {
        const id = `cmd:old:${String(i).padStart(3, "0")}`;
        yield* insertReceipt(
          id,
          i === 0 ? "project" : "thread",
          i === 0 ? "project:1" : live.id,
          oldAt,
          i % 2 === 0 ? "accepted" : "rejected",
        );
      }
      // Receipt >7d that still has a pending outbox effect: must be retained.
      yield* insertReceipt("cmd:old:active-effect", "thread", live.id, oldAt, "accepted");
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json,
          status, attempt_count, available_at, created_at, updated_at
        )
        VALUES (
          'eff:active', 'cmd:old:active-effect', ${live.id}, 'provider-turn.start', '{}',
          'pending', 0, ${recentAt}, ${oldAt}, ${oldAt}
        )
      `;
      // Recent receipts (<7d) on live thread and project: must be retained.
      yield* insertReceipt("cmd:live:recent", "thread", live.id, recentAt, "accepted");
      yield* insertReceipt("cmd:live:under-7d", "thread", live.id, boundaryRecentAt, "rejected");

      yield* deleteThread(deleted, now);
      let pauses = 0;
      const summary = yield* maintenance.pruneEventStore(
        Effect.sync(() => {
          pauses++;
        }),
      );

      assert.equal(summary.deletedReceiptCount, 66);
      assert.isAtLeast(pauses, 2);

      const remaining = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_command_receipts ORDER BY command_id ASC
      `;
      assert.deepEqual(
        remaining.map((row) => row.command_id),
        ["cmd:live:recent", "cmd:live:under-7d", "cmd:old:active-effect"],
      );

      // Advancing TestClock by 2 days ages cmd:live:under-7d past 7 days while cmd:live:recent stays.
      yield* TestClock.adjust("2 days");
      const second = yield* maintenance.pruneEventStore();
      assert.equal(second.deletedReceiptCount, 1);
      const afterSecond = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_command_receipts ORDER BY command_id ASC
      `;
      assert.deepEqual(
        afterSecond.map((row) => row.command_id),
        ["cmd:live:recent", "cmd:old:active-effect"],
      );
    }).pipe(Effect.provide(layerTest)),
);
