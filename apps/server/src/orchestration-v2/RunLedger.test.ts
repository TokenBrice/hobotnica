import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { projectRunLedger, runLedgerChangedThreads } from "./RunLedger.ts";
import { events, messageFixture, turnItemFixture } from "./testkit/OrchestrationBuilders.ts";

it.effect("ignores messages and tool items until the run they belong to completes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const parentId = ThreadId.make("thread:ledger-parent");
    const threadId = ThreadId.make("thread:ledger-child");
    const runId = RunId.make("run:ledger-child");
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, provider_instance_id, created_at, updated_at, payload_json)
      VALUES (${threadId}, 'project', 'Seat', 'codex', '2026-01-01', '2026-01-01',
        ${JSON.stringify({ lineage: { parentThreadId: parentId } })})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, 1, 'codex', 'codex', 'running', '2026-01-01',
        '{"startedAt":"2026-01-01T00:00:00.000Z","modelSelection":{"model":"gpt"}}')
    `;
    const common = { threadId, runId, occurredAt: now };
    const content: ReadonlyArray<OrchestrationV2DomainEvent> = [
      events.messageUpdated({
        ...common,
        id: "event:ledger-message",
        payload: messageFixture({
          id: MessageId.make("message:ledger"),
          threadId,
          runId,
          role: "assistant",
          text: "Done",
          createdAt: now,
        }),
      }),
      events.turnItemUpdated({
        ...common,
        id: "event:ledger-tool",
        payload: {
          id: TurnItemId.make("item:ledger"),
          type: "dynamic_tool",
          threadId,
          runId,
          nodeId: NodeId.make("node:ledger"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Tool",
          toolName: "read",
          input: {},
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      }),
    ];
    const ledgerRuns = sql<{ readonly run_id: string }>`
      SELECT run_id FROM orchestration_v2_run_ledger
    `;

    yield* projectRunLedger(sql, content);
    assert.deepEqual(yield* ledgerRuns, []);
    assert.deepEqual([...(yield* runLedgerChangedThreads(sql, content))], []);

    // From here a late reply or tool item can still change whether the run only acknowledged.
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
    yield* projectRunLedger(sql, content);
    assert.deepEqual(yield* ledgerRuns, [{ run_id: runId }]);
    assert.deepEqual(yield* runLedgerChangedThreads(sql, content), new Set([threadId, parentId]));
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("stops counting a run as an acknowledgement when a tool is still running after it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:late-tool");
    const runId = RunId.make("run:late-tool");
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, provider_instance_id, created_at, updated_at, payload_json)
      VALUES (${threadId}, 'project', 'Seat', 'codex', '2026-01-01', '2026-01-01', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, 1, 'codex', 'codex', 'completed', '2026-01-01',
        '{"startedAt":"2026-01-01T00:00:00.000Z","userMessageId":"message:wake"}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('message:wake', ${threadId}, ${runId}, 'user', 0, '2026-01-01',
        '2026-01-01', '{"delegatedCompletion":{"parentRunId":"run:parent"}}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('message:late-tool', ${threadId}, ${runId}, 'assistant', 0, '2026-01-01',
        '2026-01-01', '{"text":"OK"}')
    `;
    const common = { threadId, runId, occurredAt: now };
    const ackRuns = sql`SELECT is_ack_run FROM orchestration_v2_run_ledger`;
    yield* projectRunLedger(sql, [
      events.messageUpdated({
        ...common,
        id: "event:late-tool:message",
        payload: messageFixture({
          id: MessageId.make("message:late-tool"),
          threadId,
          runId,
          role: "assistant",
          text: "OK",
          createdAt: now,
        }),
      }),
    ]);
    assert.deepEqual(yield* ackRuns, [{ is_ack_run: 1 }]);
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('item:late-tool', ${threadId}, ${runId}, 1, 'dynamic_tool', 'running', '2026-01-01', '{}')
    `;
    yield* projectRunLedger(sql, [
      events.turnItemUpdated({
        ...common,
        id: "event:late-tool:item",
        payload: turnItemFixture({
          type: "dynamic_tool",
          id: TurnItemId.make("item:late-tool"),
          threadId,
          runId,
          nodeId: null,
          ordinal: 1,
          status: "running",
          toolName: "read",
          input: {},
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }),
      }),
    ]);
    assert.deepEqual(yield* ackRuns, [{ is_ack_run: 0 }]);
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);
