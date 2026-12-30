import { assert, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../EventSink.ts";
import {
  layerTest,
  makeThread,
  providerDriver,
  providerInstanceId,
  threadCreatedEvent,
} from "../FoundationPersistence.testkit.ts";
import { events as testEvents, subagentFixture, turnItemFixture } from "./OrchestrationBuilders.ts";
import * as ProjectionReplay from "./ProjectionReplay.ts";

const threadId = ThreadId.make("thread:projection-replay");
const runId = RunId.make("run:projection-replay");
const taskId = NodeId.make("subagent:projection-replay");

const seed = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const settledTurnItem = turnItemFixture({
    id: TurnItemId.make("turn-item:projection-replay"),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    ordinal: 1,
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: "probe",
    input: {},
  });
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    threadCreatedEvent({
      id: "event:projection-replay:thread",
      thread: makeThread(threadId, now),
      now,
    }),
    testEvents.subagentUpdated({
      id: "event:projection-replay:subagent",
      nodeId: taskId,
      providerInstanceId,
      occurredAt: now,
      payload: subagentFixture({
        id: taskId,
        threadId,
        runId,
        parentNodeId: NodeId.make("node:projection-replay:root"),
        origin: "app_owned",
        createdBy: "agent",
        prompt: "Review the change",
        status: "running",
        updatedAt: now,
        driver: providerDriver,
        providerInstanceId,
        wakeGroup: "review",
      }),
    }),
    testEvents.turnItemUpdated({
      id: "event:projection-replay:turn-item",
      threadId,
      providerInstanceId,
      occurredAt: now,
      payload: settledTurnItem,
    }),
  ];
  yield* (yield* EventSink.EventSinkV2).write({ events });
});

it.effect("rebuilds wake groups instead of keeping stale rows", () =>
  Effect.gen(function* () {
    const replay = yield* ProjectionReplay.ProjectionReplay;
    const sql = yield* SqlClient.SqlClient;
    yield* seed;
    const wakeGroups = sql`
      SELECT * FROM orchestration_v2_projection_wake_groups ORDER BY wake_group
    `;
    const recorded = yield* wakeGroups;
    assert.lengthOf(recorded, 1);
    assert.deepEqual((yield* replay.verify).driftedTables, []);

    // A disposed row refuses the replayed upsert, so only a delete can bring the group back.
    yield* sql`UPDATE orchestration_v2_projection_wake_groups SET state = 'disposed'`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_wake_groups
      SELECT parent_thread_id, parent_run_id, 'never-recorded', state, member_task_ids_json,
        settled_notice_id, created_at, updated_at
      FROM orchestration_v2_projection_wake_groups
    `;
    const drifted = yield* replay.verify;
    assert.isFalse(drifted.valid);
    assert.deepEqual(drifted.driftedTables, ["orchestration_v2_projection_wake_groups"]);
    assert.lengthOf(yield* wakeGroups, 2, "verify must not repair what it reports");

    assert.isTrue((yield* replay.rebuild).valid);
    assert.deepEqual(yield* wakeGroups, recorded);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reports projected rows lost while their thread stays readable", () =>
  Effect.gen(function* () {
    const replay = yield* ProjectionReplay.ProjectionReplay;
    const sql = yield* SqlClient.SqlClient;
    yield* seed;
    assert.isTrue((yield* replay.verify).valid);
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items`;
    const broken = yield* replay.verify;
    assert.deepEqual(broken.unreadableThreadIds, []);
    assert.deepEqual(broken.missingThreadIds, []);
    assert.equal(broken.projectionSequence, broken.expectedSequence);
    assert.deepEqual(broken.driftedTables, ["orchestration_v2_projection_turn_items"]);
    assert.isFalse(broken.valid);
    assert.isTrue((yield* replay.rebuild).valid);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses to replay when a projection table is not classified", () =>
  Effect.gen(function* () {
    const replay = yield* ProjectionReplay.ProjectionReplay;
    const sql = yield* SqlClient.SqlClient;
    yield* seed;
    yield* sql`CREATE TABLE orchestration_v2_projection_forgotten (id TEXT PRIMARY KEY)`;
    const error = yield* Effect.flip(replay.rebuild);
    assert.include(String(error.cause), "orchestration_v2_projection_forgotten");
  }).pipe(Effect.provide(layerTest)),
);
