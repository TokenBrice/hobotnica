import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  events as testEvents,
  messageFixture,
  runFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const layerTest = ProjectionStore.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory));

type EventPayload<T extends OrchestrationV2DomainEvent["type"]> = Extract<
  OrchestrationV2DomainEvent,
  { readonly type: T }
>["payload"];

const makeFixture = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:streamed-upsert");
  const runId = RunId.make("run:streamed-upsert");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
  yield* store.apply(
    testEvents.threadCreated({
      id: "event:thread",
      occurredAt: now,
      payload: threadFixture({
        id: threadId,
        projectId: ProjectId.make("project:streamed-upsert"),
        title: "Streamed upserts",
        modelSelection,
        createdAt: now,
      }),
    }),
  );
  for (const [ordinal, id] of [runId, RunId.make("run:streamed-upsert:moved")].entries()) {
    yield* store.apply(
      testEvents.runCreated({
        id: `event:${id}`,
        occurredAt: now,
        payload: runFixture({
          id,
          threadId,
          ordinal: ordinal + 1,
          modelSelection,
          userMessageId: MessageId.make(`message:${id}`),
          status: "completed",
          queuePosition: null,
          requestedAt: now,
        }),
      }),
    );
  }
  const message = messageFixture({
    id: MessageId.make("message:streamed-upsert"),
    threadId,
    runId,
    role: "assistant",
    text: "Hob",
    streaming: true,
    createdAt: now,
  });
  const nodeId = NodeId.make("node:streamed-upsert");
  const node: EventPayload<"node.updated"> = {
    id: nodeId,
    threadId,
    runId,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "tool_call",
    status: "running",
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
  const tool = turnItemFixture({
    type: "dynamic_tool",
    id: TurnItemId.make("item:streamed-upsert"),
    threadId,
    runId,
    nodeId: null,
    ordinal: 1,
    status: "running",
    toolName: "Tool",
    input: {},
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  });
  let sequence = 0;
  const base = () => ({ id: `event:streamed-upsert:${sequence++}`, occurredAt: now });
  return {
    now,
    threadId,
    movedRunId: RunId.make("run:streamed-upsert:moved"),
    message,
    node,
    tool,
    store,
    applyMessage: (payload: EventPayload<"message.updated">) =>
      store.apply(testEvents.messageUpdated({ ...base(), payload })),
    applyNode: (payload: EventPayload<"node.updated">) =>
      store.apply(testEvents.nodeUpdated({ ...base(), payload })),
    applyItem: (payload: EventPayload<"turn-item.updated">) =>
      store.apply(testEvents.turnItemUpdated({ ...base(), payload })),
  };
});

it.effect("streaming and settling a row never rewrites its identity columns", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { applyItem, applyMessage, applyNode, message, node, now, threadId, tool, store } =
      yield* makeFixture;
    const file = turnItemFixture({
      type: "file_change",
      id: TurnItemId.make("item:streamed-upsert:file"),
      threadId,
      runId: tool.runId,
      nodeId: null,
      ordinal: 2,
      status: "running",
      fileName: "octopus.ts",
      changes: [],
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    });
    yield* applyMessage(message);
    yield* applyNode(node);
    yield* applyItem(tool);
    // SQLite fires these, and rewrites the matching indexes, for any column SET merely names.
    yield* sql`
      CREATE TEMP TRIGGER reject_message_identity BEFORE UPDATE OF
        thread_id, run_id, node_id, role, streaming, created_at, search_text
      ON orchestration_v2_projection_messages
      BEGIN SELECT RAISE(ABORT, 'message identity rewritten'); END
    `;
    yield* sql`
      CREATE TEMP TRIGGER reject_node_identity BEFORE UPDATE OF
        thread_id, run_id, parent_node_id, root_node_id, kind
      ON orchestration_v2_projection_nodes
      BEGIN SELECT RAISE(ABORT, 'node identity rewritten'); END
    `;
    yield* sql`
      CREATE TEMP TRIGGER reject_item_identity BEFORE UPDATE OF
        thread_id, run_id, node_id, ordinal, type
      ON orchestration_v2_projection_turn_items
      BEGIN SELECT RAISE(ABORT, 'turn item identity rewritten'); END
    `;

    yield* applyMessage({ ...message, text: "Hobotnica" });
    yield* applyNode({ ...node, status: "completed", completedAt: now });
    for (const [index, status] of (
      ["pending", "running", "running", "waiting"] as const
    ).entries()) {
      const next = { ...tool, status, input: { index } };
      yield* applyItem(next);
      assert.deepEqual(yield* store.getTurnItem({ threadId, itemId: tool.id }), next);
      assert.deepEqual(
        yield* sql`SELECT status FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${tool.id}`,
        [{ status }],
      );
    }
    yield* applyItem({
      ...tool,
      status: "completed",
      completedAt: now,
      viewedImagePath: "preview.png",
    });
    assert.deepEqual(
      yield* sql`SELECT status, inline_work_output FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${tool.id}`,
      [{ status: "completed", inline_work_output: 1 }],
    );
    yield* applyItem(file);
    yield* applyItem({ ...file, status: "completed", completedAt: now });

    assert.deepEqual(
      yield* sql`SELECT streaming, json_extract(payload_json, '$.text') AS text
        FROM orchestration_v2_projection_messages WHERE message_id = ${message.id}`,
      [{ streaming: 1, text: "Hobotnica" }],
    );
    assert.deepEqual(
      yield* sql`SELECT status, completed_at FROM orchestration_v2_projection_nodes
        WHERE node_id = ${node.id}`,
      [{ status: "completed", completed_at: DateTime.formatIso(now) }],
    );
    // Settling makes an item searchable, so the narrow write still has to carry its text.
    assert.deepEqual(
      yield* sql`SELECT status, extended_search_text FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${file.id}`,
      [{ status: "completed", extended_search_text: "octopus.ts" }],
    );
    assert.deepEqual(
      yield* sql`SELECT COUNT(*) AS count FROM orchestration_v2_turn_item_search
        WHERE orchestration_v2_turn_item_search MATCH 'octopus'`,
      [{ count: 1 }],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a row whose identity changed takes the full upsert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { applyItem, applyMessage, applyNode, message, movedRunId, node, threadId, tool } =
      yield* makeFixture;
    const lateNodeId = NodeId.make("node:streamed-upsert:late");
    const providerTurnId = ProviderTurnId.make("provider-turn:streamed-upsert");
    yield* applyMessage(message);
    yield* applyNode(node);
    yield* applyItem(tool);

    yield* applyMessage({ ...message, runId: movedRunId, nodeId: lateNodeId });
    yield* applyNode({ ...node, runId: movedRunId, parentNodeId: lateNodeId });
    yield* applyItem({ ...tool, runId: movedRunId, nodeId: lateNodeId, providerTurnId });

    assert.deepEqual(
      yield* sql`SELECT run_id, node_id FROM orchestration_v2_projection_messages
        WHERE message_id = ${message.id}`,
      [{ run_id: movedRunId, node_id: lateNodeId }],
    );
    assert.deepEqual(
      yield* sql`SELECT run_id, parent_node_id FROM orchestration_v2_projection_nodes
        WHERE node_id = ${node.id}`,
      [{ run_id: movedRunId, parent_node_id: lateNodeId }],
    );
    assert.deepEqual(
      yield* sql`SELECT run_id, node_id, provider_turn_id FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${tool.id}`,
      [{ run_id: movedRunId, node_id: lateNodeId, provider_turn_id: providerTurnId }],
    );
    // The per-turn counts follow the item through their UPDATE OF run_id trigger.
    assert.deepEqual(
      yield* sql`SELECT run_key, item_count FROM orchestration_v2_projection_turn_item_counts
        WHERE thread_id = ${threadId}`,
      [{ run_key: movedRunId, item_count: 1 }],
    );

    yield* applyMessage({
      ...message,
      runId: movedRunId,
      nodeId: lateNodeId,
      text: "Hobotnica settled",
      streaming: false,
    });
    assert.deepEqual(
      yield* sql`SELECT message.message_id, message.streaming
        FROM orchestration_v2_message_search AS search
        JOIN orchestration_v2_projection_messages AS message ON message.rowid = search.rowid
        WHERE orchestration_v2_message_search MATCH 'settled'`,
      [{ message_id: message.id, streaming: 0 }],
    );

    // An active item can also gain inline output without changing status.
    yield* applyItem({
      ...tool,
      runId: movedRunId,
      nodeId: lateNodeId,
      providerTurnId,
      toolName: "mcp__hobotnica__delegate_task",
    });
    assert.deepEqual(
      yield* sql`SELECT status, inline_work_output FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${tool.id}`,
      [{ status: "running", inline_work_output: 1 }],
    );
  }).pipe(Effect.provide(layerTest)),
);
