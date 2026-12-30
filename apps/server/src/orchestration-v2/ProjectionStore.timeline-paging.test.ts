import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  ContextTransferId,
  CheckpointScopeId,
  ContextHandoffId,
  MessageId,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadHistoryPage,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import {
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
  addRolledBackRecoveryCandidate,
} from "./ProjectionStore.testkit.ts";

it.effect("SQL snapshot windows keep cards for requests still pending", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:pending-request-window");
    yield* store.apply({
      id: EventId.make("event:pending-request-window:thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: threadFixture({
        id: threadId,
        projectId: ProjectId.make("project:pending-request-window"),
        title: "Pending request window",
        providerInstanceId,
        modelSelection,
        createdAt: now,
      }),
    });
    let ordinal = 0;
    const itemBase = (runId: RunId, nodeId: NodeId, id: string) => ({
      id: TurnItemId.make(`item:pending-request-window:${id}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ++ordinal,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const request = (id: string, nodeId: NodeId, kind: "user_input" | "command") => ({
      id: RuntimeRequestId.make(`request:pending-request-window:${id}`),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      responseCapability: {
        type: "live" as const,
        providerSessionId: ProviderSessionId.make("session:pending-request-window"),
      },
      createdAt: now,
    });
    const turnCount = THREAD_HISTORY_PAGE_POLICY.maxUserTurns + 4;
    for (let turn = 1; turn <= turnCount; turn += 1) {
      const runId = RunId.make(`run:pending-request-window:${turn}`);
      const nodeId = NodeId.make(`node:pending-request-window:${turn}`);
      yield* store.apply({
        id: EventId.make(`event:pending-request-window:run:${turn}`),
        type: "run.created",
        threadId,
        runId,
        nodeId,
        driver,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          ordinal: turn,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make(`message:pending-request-window:${turn}`),
          rootNodeId: nodeId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      const items: Array<OrchestrationV2TurnItem> = [
        {
          ...itemBase(runId, nodeId, `message:${turn}`),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message:pending-request-window:${turn}`),
          inputIntent: "turn_start",
          text: `Turn ${turn}`,
          attachments: [],
        },
      ];
      if (turn === 1) {
        const question = {
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "All", description: "Everything" }],
        };
        items.push(
          {
            ...itemBase(runId, nodeId, "question:pending"),
            status: "running",
            type: "user_input_request",
            requestId: request("question:pending", nodeId, "user_input").id,
            questions: [question],
          },
          {
            ...itemBase(runId, nodeId, "approval:pending"),
            status: "running",
            type: "approval_request",
            requestId: request("approval:pending", nodeId, "command").id,
            requestKind: "command",
            prompt: "rm -rf build",
          },
          {
            ...itemBase(runId, nodeId, "question:resolved"),
            type: "user_input_request",
            requestId: request("question:resolved", nodeId, "user_input").id,
            questions: [question],
          },
        );
        for (const [id, kind, status] of [
          ["question:pending", "user_input", "pending"],
          ["approval:pending", "command", "pending"],
          ["question:resolved", "user_input", "resolved"],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:pending-request-window:request:${id}`),
            type: "runtime-request.updated",
            threadId,
            nodeId,
            driver,
            occurredAt: now,
            payload: {
              ...request(id, nodeId, kind),
              status,
              resolvedAt: status === "pending" ? null : now,
            },
          });
        }
      }
      for (const item of items) {
        yield* store.apply({
          id: EventId.make(`event:pending-request-window:${item.id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: item,
        });
      }
    }

    const pendingCardIds = [
      TurnItemId.make("item:pending-request-window:question:pending"),
      TurnItemId.make("item:pending-request-window:approval:pending"),
    ];
    const { statements, tracer } = traceSqlStatements();
    const snapshot = yield* store
      .getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })
      .pipe(Effect.withTracer(tracer));
    const sql = yield* SqlClient.SqlClient;
    const query = statements.find(
      (statement) =>
        statement.includes("FROM orchestration_v2_projection_runtime_requests AS request") &&
        statement.includes("SELECT item.payload_json"),
    );
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
    )).map((row) => row.detail);
    assert.include(
      plan[0],
      "SEARCH request USING INDEX orchestration_v2_projection_runtime_requests_thread_status_idx",
    );
    assert.include(
      plan[1],
      "SEARCH item USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
    );
    const bounded = buildBoundedThreadProjection({
      projection: snapshot.projection,
      snapshotSequence: snapshot.snapshotSequence,
    });
    assert.isTrue(bounded.hasMoreHistory);
    assert.notInclude(
      bounded.projection.turnItems.map((item) => item.id),
      TurnItemId.make("item:pending-request-window:question:resolved"),
    );
    for (const projection of [snapshot.projection, bounded.projection]) {
      const visibleIds = projection.visibleTurnItems.map((row) => row.sourceItemId);
      assert.notInclude(visibleIds, TurnItemId.make("item:pending-request-window:message:1"));
      assert.includeMembers(
        projection.turnItems.map((item) => item.id),
        pendingCardIds,
      );
      for (const id of pendingCardIds) assert.notInclude(visibleIds, id);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL snapshot windows leave handoff bodies in SQLite without changing the wire", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:handoff-window");
    yield* store.apply({
      id: EventId.make("event:handoff-window:thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: threadFixture({
        id: threadId,
        projectId: ProjectId.make("project:handoff-window"),
        title: "Handoff window",
        providerInstanceId,
        modelSelection,
        createdAt: now,
      }),
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:handoff-window");
    const earlierItemId = TurnItemId.make("item:handoff-window:earlier");
    const handoff = (id: string, status: "ready" | "superseded") => ({
      id: ContextHandoffId.make(`handoff:handoff-window:${id}`),
      transferId: null,
      threadId,
      targetRunId: RunId.make("run:handoff-window"),
      fromProviderThreadIds: [providerThreadId],
      toProviderThreadId: providerThreadId,
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "full_thread_summary" as const,
      status,
      summaryMessageId: null,
      summaryText: `Summary ${id}`,
      history: {
        messages: [
          {
            role: "user" as const,
            text: "Earlier request ".repeat(1_000),
            threadId,
            runId: null,
            itemId: earlierItemId,
            providerThreadId,
            status: "completed",
            kind: "user_message",
          },
        ],
        coverage: "full",
        omittedItems: 0,
      },
      delivery: { nativeThreadId: "native", status: "injected" as const, itemIds: [earlierItemId] },
      createdByProviderInstanceId: providerInstanceId,
      createdAt: now,
      updatedAt: now,
    });
    // The window keeps a ready handoff and one its rows show; the third is outside it.
    const handoffs = [
      handoff("ready", "ready"),
      handoff("shown", "superseded"),
      handoff("old", "superseded"),
    ];
    for (const payload of handoffs) {
      yield* store.apply({
        id: EventId.make(`event:${payload.id}`),
        type: "context-handoff.updated",
        threadId,
        occurredAt: now,
        payload,
      });
    }
    yield* store.apply({
      id: EventId.make("event:handoff-window:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: turnItemFixture({
        id: TurnItemId.make("item:handoff-window:handoff"),
        threadId,
        runId: null,
        nodeId: null,
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "handoff",
        contextHandoffId: handoffs[1]!.id,
        fromProviderThreadIds: [providerThreadId],
        toProviderThreadId: providerThreadId,
        fromProviderInstanceIds: [providerInstanceId],
        toProviderInstanceId: providerInstanceId,
        strategy: "full_thread_summary",
      }),
    });

    const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
    const windowHandoffs = window.projection.contextHandoffs;
    assert.deepEqual(
      windowHandoffs.map((row) => row.id),
      [handoffs[0]!.id, handoffs[1]!.id],
    );
    for (const row of windowHandoffs) {
      assert.isUndefined(row.history);
      assert.isUndefined(row.delivery);
    }
    const full = yield* store.getThreadSnapshot(threadId);
    assert.deepEqual(full.projection.contextHandoffs, handoffs);
    assert.deepEqual(
      buildBoundedThreadStreamSnapshot(window),
      buildBoundedThreadStreamSnapshot({
        ...window,
        projection: { ...window.projection, contextHandoffs: handoffs.slice(0, 2) },
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectionStoreV2: timeline and paging", (it) => {
  it.effect("reads a fixed SQL turn-item window for long histories and repeated clients", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:bounded-sql-history");
      // The raw SQL edits below stand in for committed writes, which always append a thread event.
      let revision = 0;
      const committed = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        sql`INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`event:bounded-sql-history:revision:${++revision}`}, 'thread', ${threadId}, ${revision},
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )`.pipe(Effect.andThen(read));
      const historyPage = (...args: Parameters<typeof projectionStore.getThreadHistoryPage>) =>
        committed(projectionStore.getThreadHistoryPage(...args));
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:bounded-sql-history"),
          title: "Bounded SQL history",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });

      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 1; ordinal <= 1_000; ordinal += 1) {
            const id = `turn-item:bounded-sql-history:${ordinal}`;
            const runId = `run:bounded-sql-history:${ordinal}`;
            const message = ordinal === 1 || ordinal === 1_000;
            yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal}, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
            ${encodeUnknownJsonString({
              id: runId,
              threadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: `message:bounded-sql-history:${ordinal}`,
              rootNodeId: `node:bounded-sql-history:${ordinal}`,
              activeAttemptId: null,
              status: "completed",
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              contextHandoffId: null,
            })}
          )
        `;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            ${message ? "user_message" : "command_execution"}, 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `command ${ordinal}`,
              input: `echo ${ordinal}`,
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              ...(message
                ? {
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: `message:bounded-sql-history:${ordinal}`,
                    inputIntent: "turn_start",
                    text: `Turn ${ordinal}`,
                    attachments: [],
                  }
                : { type: "command_execution" }),
            })}
          )
        `;
          }
        }),
      );

      for (const ordinal of [1, 1_000]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-sql-history:message:${ordinal}`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: messageFixture({
            id: MessageId.make(`message:bounded-sql-history:${ordinal}`),
            threadId,
            runId: RunId.make(`run:bounded-sql-history:${ordinal}`),
            nodeId: NodeId.make(`node:bounded-sql-history:${ordinal}`),
            text: `Turn ${ordinal}`,
            createdAt: now,
          }),
        });
      }
      const scopeId = CheckpointScopeId.make("scope:bounded-sql-history:root");
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:scope"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId: RunId.make("run:bounded-sql-history:1000"),
          nodeId: NodeId.make("node:bounded-sql-history:1000"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo/worktree",
          createdAt: now,
        },
      });

      const snapshots = yield* Effect.all(
        Array.from({ length: 4 }, () =>
          projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 }),
        ),
        { concurrency: 4 },
      );
      for (const snapshot of snapshots) {
        assert.lengthOf(snapshot.projection.turnItems, 76);
        assert.lengthOf(snapshot.projection.runs, 76);
        assert.lengthOf(snapshot.projection.visibleTurnItems, 76);
        assert.strictEqual(snapshot.projection.turnItems[0]?.ordinal, 925);
        assert.strictEqual(snapshot.projection.turnItems.at(-1)?.ordinal, 1_000);
        assert.deepEqual(
          snapshot.projection.messages.map((message) => message.id),
          [MessageId.make("message:bounded-sql-history:1000")],
        );
        assert.deepEqual(
          snapshot.projection.checkpointScopes.map((scope) => scope.id),
          [scopeId],
        );
      }
      const humanWindow = () =>
        projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: 77,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        });
      assert.lengthOf(
        (yield* humanWindow()).projection.turnItems,
        THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
      );
      // With the newest user turn 1,000 rows back, the window pages from inside it.
      const setNewestTurnType = (type: "command_execution" | "user_message") => sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = ${type}, payload_json = json_set(payload_json, '$.type', ${type})
        WHERE thread_id = ${threadId} AND ordinal = 1000
      `;
      yield* setNewestTurnType("command_execution");
      assert.lengthOf((yield* humanWindow()).projection.turnItems, 77);
      yield* setNewestTurnType("user_message");

      // Fewer than 75 rows still need a byte pass after materializing wire payloads.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'assistant_message', payload_json = json_set(payload_json,
          '$.type', 'assistant_message', '$.text', ${"x".repeat(40_000)},
          '$.messageId', turn_item_id, '$.streaming', json('false'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 70
      `;
      const byteCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:71"),
        position: 70,
      });
      const bytePage = yield* historyPage(threadId, byteCursor);
      assert.isAbove(bytePage.items.length, 0);
      assert.isBelow(bytePage.items.length, 70);
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(bytePage.items), "utf8"),
        THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      );
      const byteIds = bytePage.items.map((row) => String(row.sourceItemId));
      let byteNext = bytePage.nextCursor;
      for (let pages = 0; byteNext !== null; pages += 1) {
        assert.isBelow(pages, 70);
        const page = yield* historyPage(threadId, byteNext);
        assert.isAbove(page.items.length, 0);
        byteIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        byteNext = page.nextCursor;
      }
      assert.deepEqual(
        byteIds,
        Array.from({ length: 70 }, (_, index) => `turn-item:bounded-sql-history:${index + 1}`),
      );

      // Selected message reads recover ordinals for only the loaded messages, while 69
      // unloaded assistant messages remain in the thread's history.
      const firstMessageId = MessageId.make("message:bounded-sql-history:1");
      const lastMessageId = MessageId.make("message:bounded-sql-history:1000");
      const insertMessageItem = (
        suffix: string,
        itemThreadId: string,
        ordinal: number,
        messageId: string | null | undefined,
      ) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${`turn-item:bounded-sql-history:ordinal-${suffix}`}, ${itemThreadId}, NULL, NULL, NULL,
          NULL, NULL, ${ordinal}, 'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({ messageId })}
        )
      `;
      yield* insertMessageItem("duplicate", threadId, 0, lastMessageId);
      yield* insertMessageItem(
        "other-thread",
        "thread:bounded-sql-history:other",
        -1,
        firstMessageId,
      );
      yield* insertMessageItem("null-id", threadId, -2, null);
      yield* insertMessageItem("missing-id", threadId, -3, undefined);
      const absentMessageId = MessageId.make("message:bounded-sql-history:absent");
      const messageReadTrace = traceSqlStatements();
      const selected = yield* projectionStore
        .getMessagesById(threadId, [firstMessageId, lastMessageId, firstMessageId, absentMessageId])
        .pipe(Effect.withTracer(messageReadTrace.tracer));
      assert.isFalse(messageReadTrace.statements.some((query) => query.includes("turn_items")));
      assert.equal(selected.size, 2);
      assert.equal(selected.get(firstMessageId)?.id, firstMessageId);
      assert.equal(selected.get(lastMessageId)?.id, lastMessageId);
      assert.isFalse(selected.has(absentMessageId));
      assert.equal((yield* projectionStore.getMessagesById(threadId, [])).size, 0);
      assert.equal(
        (yield* projectionStore.getMessagesById(ThreadId.make("other-thread"), [firstMessageId]))
          .size,
        0,
      );
      const readMessageIds = (filter?: ProjectionStore.ProjectionRecordFilter) =>
        projectionStore
          .getThreadRecords(threadId, ["messages"], filter)
          .pipe(Effect.map(({ messages }) => messages.map((message) => message.id)));
      const canonical = yield* projectionStore.getThreadRecords(threadId, ["messages"]);
      for (const message of canonical.messages) assert.deepEqual(selected.get(message.id), message);
      assert.deepEqual(yield* readMessageIds(), [lastMessageId, firstMessageId]);
      assert.deepEqual(yield* readMessageIds({ messageRoles: ["user", "assistant"] }), [
        lastMessageId,
        firstMessageId,
      ]);
      for (const filter of [
        {
          messageIds: [
            firstMessageId,
            lastMessageId,
            MessageId.make("message:bounded-sql-history:absent"),
          ],
        },
        { messageRoles: ["user" as const] },
        {
          messageRunIds: [
            RunId.make("run:bounded-sql-history:1"),
            RunId.make("run:bounded-sql-history:1000"),
          ],
        },
      ]) {
        assert.deepEqual(yield* readMessageIds(filter), [lastMessageId, firstMessageId]);
      }
      assert.deepEqual(yield* readMessageIds({ messageIds: [] }), []);
      assert.deepEqual(yield* readMessageIds({ messageIds: [firstMessageId] }), [firstMessageId]);
      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id LIKE 'turn-item:bounded-sql-history:ordinal-%'
      `;

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 70
      `;

      // A targeted page that needs more than 20 human turns must still reach its target
      // after the byte pass re-bounds it.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json,
          '$.type', 'user_message', '$.createdBy', 'user', '$.creationSource', 'web',
          '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn',
          '$.attachments', json('[]'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 600 AND 624
      `;
      const targetedPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:625"),
          position: 624,
        }),
        "turn-item:bounded-sql-history:600",
      );
      assert.strictEqual(
        String(targetedPage.items[0]?.sourceItemId),
        "turn-item:bounded-sql-history:600",
      );
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 600 AND 624
      `;

      // A turn split by the row budget keeps an interrupt result's request on the same page.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:500',
          type = CASE ordinal WHEN 500 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END,
          payload_json = json_set(payload_json,
            '$.runId', 'run:bounded-sql-history:500', '$.message', 'Stop',
            '$.type', CASE ordinal WHEN 500 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END)
        WHERE thread_id = ${threadId} AND ordinal IN (500, 580)
      `;
      const interruptPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:590"),
          position: 589,
        }),
      );
      const interruptIds = interruptPage.items.map((row) => String(row.sourceItemId));
      assert.include(interruptIds, "turn-item:bounded-sql-history:580");
      assert.include(interruptIds, "turn-item:bounded-sql-history:500");
      assert.notInclude(interruptIds, "turn-item:bounded-sql-history:501");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:' || ordinal, type = 'command_execution',
          payload_json = json_set(payload_json,
            '$.runId', 'run:bounded-sql-history:' || ordinal, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal IN (500, 580)
      `;

      // A settled subagent of an old run is outside the window; its page carries its record.
      const subagentId = NodeId.make("node:bounded-sql-history:subagent");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'subagent', payload_json = json_set(payload_json,
          '$.type', 'subagent', '$.subagentId', ${subagentId}, '$.origin', 'provider_native',
          '$.driver', ${driver}, '$.providerInstanceId', ${providerInstanceId},
          '$.childThreadId', json('null'), '$.prompt', 'Look', '$.result', 'Done')
        WHERE thread_id = ${threadId} AND ordinal = 580
      `;
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:subagent"),
        type: "subagent.updated",
        threadId,
        nodeId: subagentId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: subagentFixture({
          id: subagentId,
          threadId,
          runId: RunId.make("run:bounded-sql-history:580"),
          parentNodeId: NodeId.make("node:bounded-sql-history:580"),
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          prompt: "Look",
          title: "Old child",
          model: "claude-haiku-4-5-20251001",
          status: "completed",
          result: "Done",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        }),
      });
      assert.deepEqual(
        (yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 })).projection
          .subagents,
        [],
      );
      const subagentPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:590"),
          position: 589,
        }),
      );
      assert.deepEqual(
        subagentPage.subagents?.map((agent) => [agent.id, agent.model]),
        [[subagentId, "claude-haiku-4-5-20251001"]],
      );
      yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ${subagentId}`;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal = 580
      `;

      // Older pages and timeline pages read the rows near the page, not the whole history. A
      // full index that another read left cached gives the same page.
      const pageStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recordPageStatements = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        committed(
          read.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              pageStatements.push(statement.compile());
              return Effect.succeed(statement);
            }),
          ),
        );
      const olderCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:990"),
        position: 989,
      });
      const ordinalsFrom = (first: number, length: number) =>
        Array.from({ length }, (_, index) => first + index);
      for (const workMode of [undefined, "deferred"] as const) {
        const read = (throughEntryId?: string) =>
          projectionStore.getThreadHistoryPage(
            threadId,
            olderCursor,
            throughEntryId,
            false,
            workMode,
          );
        const page = yield* recordPageStatements(read());
        assert.deepEqual(
          page.items.map((row) => row.item.ordinal),
          ordinalsFrom(915, 75),
        );
        assert.strictEqual(decodeThreadHistoryCursor(page.nextCursor!).p, 914);
        // A jump to an entry reads the full index and leaves it cached. With work, it looks for
        // inline output only in its page's runs, not in a run after its cursor.
        const scannedRuns: Array<string> = [];
        yield* read("turn-item:bounded-sql-history:950").pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [query, params] = statement.compile();
            if (query.includes("item.inline_work_output = 1")) scannedRuns.push(String(params[0]));
            return Effect.succeed(statement);
          }),
        );
        assert.deepEqual(
          [
            scannedRuns.length,
            scannedRuns.some((runs) => runs.includes('"run:bounded-sql-history:950"')),
            scannedRuns.some((runs) => runs.includes('"run:bounded-sql-history:995"')),
          ],
          workMode === undefined ? [0, false, false] : [1, true, false],
        );
        assert.deepEqual(yield* read(), page);
      }
      for (const [view, ordinals] of [
        ["activity", ordinalsFrom(902, 20)],
        ["messages", [1000]],
      ] as const) {
        const read = projectionStore.getTimelinePage(threadId, {
          afterPosition: 900,
          limit: 20,
          view,
        });
        const page = yield* recordPageStatements(read);
        assert.deepEqual(
          page.items.map((row) => [row.item.ordinal, row.position]),
          ordinals.map((ordinal) => [ordinal, ordinal - 1]),
        );
        assert.strictEqual(page.totalItems, 1000);
        // An attachment lookup reads the full index and leaves it cached.
        yield* projectionStore.getTimelinePage(threadId, { attachmentId: "absent", limit: 1 });
        assert.deepEqual(yield* read, page);
      }
      {
        const pagePath = "file:/history-page-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(pagePath);
        yield* sql`VACUUM INTO ${pagePath}`;
        // Only statements that count positions may grow with the history, and those read an
        // index alone. Every other statement costs the same when the rows below the page are gone.
        const countsPositions = ([query]: readonly [string, ReadonlyArray<unknown>]) =>
          /COUNT\(\*\)|OFFSET/.test(query);
        for (const [query, params] of pageStatements.filter(countsPositions)) {
          const plan = copy
            .prepare(`EXPLAIN QUERY PLAN ${query}`)
            .all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail))
            .filter((detail) => detail.includes("orchestration_v2_projection_turn_items"));
          assert.isTrue(
            plan.every((detail) => detail.includes("COVERING INDEX")),
            `${query}\n${plan.join("\n")}`,
          );
        }
        const rowReads = pageStatements.filter((statement) => !countsPositions(statement));
        const rowReadSteps = () =>
          rowReads.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const fullSteps = rowReadSteps();
        assert.isAbove(fullSteps, 0);
        copy.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 400",
        );
        assert.isAtMost(fullSteps, rowReadSteps() * 1.1);
      }
      // Rows that a rolled-back run hides below the page still shift every position above them.
      const setOldRunStatus = (status: "rolled_back" | "completed") => sql`
        UPDATE orchestration_v2_projection_runs
        SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 100 AND 109`;
      yield* setOldRunStatus("rolled_back");
      for (const inclusive of [false, true]) {
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:105",
          position: 2,
          inclusive,
        });
        const hiddenAnchorPage = yield* historyPage(threadId, cursor);
        assert.strictEqual(hiddenAnchorPage.items.at(-1)?.item.ordinal, 99);
        const work = yield* historyPage(
          threadId,
          cursor,
          "turn-item:bounded-sql-history:99",
          false,
          "work",
        );
        assert.deepEqual(
          work.items.map((row) => row.item.ordinal),
          [99],
        );
      }
      for (const [sourceThreadId, sourceItemId] of [
        [threadId, "turn-item:bounded-sql-history:gone"],
        ["thread:other", "turn-item:bounded-sql-history:105"],
      ] as const) {
        const failure = yield* historyPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId,
            sourceItemId,
            position: 2,
          }),
        ).pipe(Effect.flip);
        assert.strictEqual(failure._tag, "ProjectionStoreReadError");
      }
      const shiftedPage = yield* historyPage(threadId, olderCursor);
      assert.strictEqual(decodeThreadHistoryCursor(shiftedPage.nextCursor!).p, 904);
      const shiftedTimeline = yield* committed(
        projectionStore.getTimelinePage(threadId, {
          afterPosition: 900,
          limit: 1,
          view: "activity",
        }),
      );
      assert.deepEqual(
        [shiftedTimeline.totalItems, shiftedTimeline.items[0]?.item.ordinal],
        [990, 912],
      );
      yield* setOldRunStatus("completed");

      const retainedRequestPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH selected AS (
          SELECT run_id, type
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 77
        )
        SELECT request.payload_json
        FROM orchestration_v2_projection_turn_items AS request
        WHERE request.run_id IN (
            SELECT run_id FROM selected
            WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
          )
          AND request.type = 'run_interrupt_request'
      `;
      assert.isTrue(
        retainedRequestPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_run_ordinal_idx"),
        ),
      );

      const older = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: 76,
        anchorItemId: TurnItemId.make("turn-item:bounded-sql-history:925"),
      });
      assert.lengthOf(older.projection.turnItems, 76);
      assert.lengthOf(older.projection.runs, 76);
      assert.strictEqual(older.projection.turnItems[0]?.ordinal, 850);
      assert.strictEqual(older.projection.turnItems.at(-1)?.ordinal, 925);

      const itemId = TurnItemId.make("turn-item:bounded-sql-history:925");
      const stored = yield* projectionStore.getTurnItem({ threadId, itemId });
      assert.strictEqual(stored?.type === "command_execution" ? stored.output : undefined, "ok");
      assert.isNull(
        yield* projectionStore.getTurnItem({ threadId: ThreadId.make("thread:other"), itemId }),
      );

      const sqlPageLimit = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
      const initialSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
      const initialPage = buildBoundedThreadProjection({
        projection: initialSnapshot.projection,
        snapshotSequence: initialSnapshot.snapshotSequence,
      });
      const loadedIds = initialPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let cursor = initialPage.historyCursor;
      let pageCount = 1;
      while (cursor !== null) {
        const anchorItemId = TurnItemId.make(decodeThreadHistoryCursor(cursor).si);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 20,
          anchorItemId,
        });
        assert.isAtMost(
          snapshot.projection.visibleTurnItems.length,
          THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        );
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        loadedIds.push(...page.items.map((row) => String(row.sourceItemId)));
        pageCount += 1;
        cursor = page.nextCursor;
      }

      assert.isAtLeast(pageCount, 3);
      assert.lengthOf(loadedIds, 1_000);
      assert.strictEqual(new Set(loadedIds).size, 1_000);
      assert.deepEqual(
        loadedIds.toSorted(
          (left, right) => Number(left.split(":").at(-1)) - Number(right.split(":").at(-1)),
        ),
        Array.from({ length: 1_000 }, (_, index) => `turn-item:bounded-sql-history:${index + 1}`),
      );

      yield* setNewestTurnType("command_execution");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:1',
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:1')
        WHERE thread_id = ${threadId}
      `;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 1000,
        payload_json = json_set(payload_json, '$.ordinal', 1000)
        WHERE thread_id = ${threadId} AND ordinal = 999`;
      const promptId = TurnItemId.make("turn-item:bounded-sql-history:1");
      const { statements: deferredStatements, tracer: deferredTracer } = traceSqlStatements();
      const deferred = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(Effect.withTracer(deferredTracer));
      const deferredQuery = deferredStatements.find((statement) =>
        statement.includes("blocked_runs AS MATERIALIZED"),
      );
      assert.isDefined(deferredQuery);
      const deferredPlan = yield* sql.unsafe<{
        readonly id: number;
        readonly parent: number;
        readonly detail: string;
      }>(`EXPLAIN QUERY PLAN ${deferredQuery}`);
      const blockedRunsPlan = deferredPlan.find((row) => row.detail === "MATERIALIZE blocked_runs");
      assert.isDefined(blockedRunsPlan);
      const blockedLookup = deferredPlan.find(
        (row) => row.parent === blockedRunsPlan!.id && row.detail.startsWith("SEARCH "),
      );
      assert.include(blockedLookup?.detail ?? "", "run_id=?");
      assert.lengthOf(deferred.projection.visibleTurnItems, 3);
      assert.strictEqual(deferred.projection.visibleTurnItems[0]?.sourceItemId, promptId);
      const anchor = deferred.projection.visibleTurnItems[1]!;
      assert.strictEqual(anchor.item.deferredWork?.itemCount, 999);
      const workIds = new Set<TurnItemId>();
      let workCursor: string | null = anchor.item.deferredWork!.cursor;
      for (let pages = 0; workCursor !== null; pages += 1) {
        assert.isBelow(pages, 20);
        const page: OrchestrationV2ThreadHistoryPage = yield* historyPage(
          threadId,
          workCursor,
          anchor.sourceItemId,
          false,
          "work",
        );
        assert.isAtMost(page.items.length, 75);
        for (const row of page.items) workIds.add(row.sourceItemId);
        workCursor = page.nextCursor;
      }
      assert.strictEqual(workIds.size, 999);
      const secondItemId = TurnItemId.make("turn-item:bounded-sql-history:2");
      const secondItem = {
        id: secondItemId,
        threadId,
        runId: (yield* projectionStore.getTurnItem({ threadId, itemId: secondItemId }))!.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed" as const,
        title: "command 2",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const writeSecondItem = (item: OrchestrationV2TurnItem) =>
        projectionStore.apply({
          id: EventId.make(`event:bounded-sql-history:item-2:${item.type}`),
          type: "turn-item.updated",
          threadId,
          runId: secondItem.runId ?? undefined,
          driver,
          occurredAt: now,
          payload: item,
        });
      for (const inline of [
        { toolName: "t3-code.delegate_task" },
        { toolName: "mcp__t3_code__delegate_task" },
        { toolName: "mcp__docs__search", output: { next: "Delegate-Task" } },
        { toolName: "view_image", viewedImagePath: "/repo/screenshot.png" },
        { toolName: "mcp__docs__chart", output: { [MCP_APP_OUTPUT_KEY]: { uri: "ui://chart" } } },
        { toolName: "mcp__t3-code__send_to_user" },
        // OpenCode Code Mode reports a nested send_to_user call as one `execute` item.
        { toolName: "execute", output: JSON.stringify({ sentMessage: "Draft" }) },
      ]) {
        yield* writeSecondItem({
          ...secondItem,
          type: "dynamic_tool",
          input: {},
          ...inline,
        });
        const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        });
        assert.isUndefined(
          window.projection.visibleTurnItems.find((row) => row.item.ordinal === 2)?.item
            .deferredWork,
        );
        assert.strictEqual(
          window.projection.visibleTurnItems.find((row) => row.item.deferredWork)?.item.ordinal,
          3,
        );
        const newestCursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:1000",
          position: 1000,
        });
        const page = yield* historyPage(threadId, newestCursor, undefined, false, "deferred");
        assert.isUndefined(page.items.find((row) => row.item.ordinal === 2)?.item.deferredWork);
        // A page that reads the full index, as a jump to an entry does, looks for inline output
        // only in its own runs.
        const pageRead = traceSqlStatements();
        yield* historyPage(
          threadId,
          newestCursor,
          "turn-item:bounded-sql-history:2",
          false,
          "deferred",
        ).pipe(Effect.withTracer(pageRead.tracer));
        const payloadScans = pageRead.statements.filter((statement) =>
          statement.includes("item.inline_work_output = 1"),
        );
        assert.lengthOf(payloadScans, 1);
        assert.include(payloadScans[0], "item.run_id IS json_extract(wanted.value, '$.id')");
      }
      // Until its run is scanned, a cursor on inline output is hidden inside a work group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool',
        payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 't3-code.delegate_task'),
        inline_work_output = 1 WHERE thread_id = ${threadId} AND ordinal = 4`;
      const sharedRunId = "run:bounded-sql-history:1";
      // A work page of rows that have no run leaves their inline output out too.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 3 AND 6`;
      const runlessWork = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:6",
          position: 6,
          inclusive: true,
        }),
        "turn-item:bounded-sql-history:3",
        false,
        "work",
      );
      assert.deepEqual(
        runlessWork.items.map((row) => row.item.ordinal),
        [3, 5, 6],
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId}
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 3 AND 6`;
      // A stale position selects from the cursor row itself, or from more than a page after it
      // once the later rows are another run's and cannot fold.
      for (const [position, laterStatus, laterRun] of [
        [0, "completed", sharedRunId],
        [999, "running", "run:bounded-sql-history:300"],
      ] as const) {
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = ${laterStatus},
          run_id = ${laterRun},
          payload_json = json_set(payload_json, '$.status', ${laterStatus}, '$.runId', ${laterRun})
          WHERE thread_id = ${threadId} AND ordinal >= 300`;
        const beforeInlineOutput = yield* historyPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "turn-item:bounded-sql-history:4",
            position,
          }),
          undefined,
          false,
          "deferred",
        );
        assert.deepEqual(
          beforeInlineOutput.items.map((row) => row.item.ordinal),
          [1, 2, 3],
        );
      }
      // The cursor's run can hold the only inline output in a folded group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET status = CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END,
          run_id = CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRunId} END,
          payload_json = json_set(payload_json,
            '$.status', CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END,
            '$.runId', CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRunId} END)
        WHERE thread_id = ${threadId} AND ordinal >= 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool',
        payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 't3-code.delegate_task'),
        inline_work_output = 1 WHERE thread_id = ${threadId} AND ordinal = 720`;
      const beforeFoldedCursor = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:801",
          position: 0,
        }),
        undefined,
        false,
        "deferred",
      );
      assert.strictEqual(beforeFoldedCursor.items.at(-1)?.item.ordinal, 720);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed',
        run_id = ${sharedRunId},
        payload_json = json_set(payload_json, '$.status', 'completed', '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal >= 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution'), inline_work_output = 0
        WHERE thread_id = ${threadId} AND ordinal IN (4, 720)`;
      yield* writeSecondItem({
        ...secondItem,
        type: "command_execution",
        input: "echo 2",
        output: "ok",
        exitCode: 0,
      });
      for (const [ordinal, status] of [
        [0, "completed"],
        [1, "superseded"],
        [2, "running"],
      ] as const) {
        const attempt = {
          id: `attempt:bounded-sql-history:${ordinal}`,
          runId: sharedRunId,
          attemptOrdinal: ordinal + 1,
          rootNodeId: `node:bounded-sql-history:attempt-${ordinal === 0 ? 1 : ordinal}`,
          providerInstanceId,
          providerThreadId: "provider-thread:bounded-sql-history",
          providerTurnId: null,
          reason: ordinal === 1 ? "initial" : "steering_restart",
          status,
          startedAt: nowIso,
          completedAt: status === "superseded" ? nowIso : null,
        };
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json)
          VALUES (${attempt.id}, ${threadId}, ${sharedRunId}, ${attempt.attemptOrdinal}, ${attempt.rootNodeId}, ${providerInstanceId}, ${providerInstanceId}, ${attempt.providerThreadId}, NULL, ${status}, ${encodeUnknownJsonString(attempt)})`;
      }
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET node_id = CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bounded-sql-history:attempt-1' ELSE 'node:bounded-sql-history:attempt-2' END,
          payload_json = json_set(payload_json, '$.nodeId', CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bounded-sql-history:attempt-1' ELSE 'node:bounded-sql-history:attempt-2' END)
        WHERE thread_id = ${threadId}`;
      for (const status of ["completed", "running"]) {
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status},
          payload_json = json_set(payload_json, '$.status', ${status}) WHERE run_id = ${sharedRunId}`;
        const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        });
        const oldWork = window.projection.visibleTurnItems.find((row) => row.item.deferredWork);
        assert.strictEqual(oldWork?.item.deferredWork?.itemCount, 987);
        // A jump to an entry reads the full index, which folds the same group.
        const jump = yield* historyPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "turn-item:bounded-sql-history:1000",
            position: 1000,
          }),
          oldWork!.sourceItemId,
          false,
          "deferred",
        );
        assert.strictEqual(
          jump.items.find((row) => row.item.deferredWork)?.item.deferredWork?.itemCount,
          987,
        );
        let cursor: string | null = oldWork!.item.deferredWork!.cursor;
        const loaded = new Set<TurnItemId>();
        for (let pages = 0; cursor !== null; pages += 1) {
          assert.isBelow(pages, 20);
          const page: OrchestrationV2ThreadHistoryPage = yield* historyPage(
            threadId,
            cursor,
            oldWork!.sourceItemId,
            false,
            "work",
          );
          for (const row of page.items) loaded.add(row.sourceItemId);
          cursor = page.nextCursor;
        }
        assert.strictEqual(loaded.size, 987);
        assert.isFalse(loaded.has(TurnItemId.make("turn-item:bounded-sql-history:10")));
      }
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed',
        payload_json = json_set(payload_json, '$.status', 'completed') WHERE run_id = ${sharedRunId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET node_id = NULL,
        payload_json = json_set(payload_json, '$.nodeId', NULL) WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL,
        payload_json = json_set(payload_json, '$.runId', NULL)
        WHERE thread_id = ${threadId} AND ordinal > 1 AND ordinal < 851`;
      const inlineWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isFalse(inlineWindow.projection.visibleTurnItems.some((row) => row.item.deferredWork));
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId},
        payload_json = json_set(payload_json, '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal = 850`;
      const deferredWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isTrue(
        deferredWindow.projection.visibleTurnItems.some(
          (row) => row.item.deferredWork?.itemCount === 151,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:1',
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:1')
        WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 999,
        payload_json = json_set(payload_json, '$.ordinal', 999)
        WHERE turn_item_id = 'turn-item:bounded-sql-history:999'`;
      // Work folded below the newest 502 visible rows still counts its whole group, so the
      // 100 commands after the messages stay hidden in the 398-item group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'assistant_message',
        payload_json = json_set(payload_json, '$.type', 'assistant_message', '$.text', 'Working',
          '$.messageId', turn_item_id, '$.streaming', json('false'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 300 AND 899`;
      const straddledWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      const straddledOrdinals = [
        ...Array.from({ length: sqlPageLimit }, (_, index) => 900 - sqlPageLimit + index),
        1000,
      ];
      assert.deepEqual(
        straddledWindow.projection.turnItems.map((item) => item.ordinal),
        straddledOrdinals,
      );
      // A run that starts with work (a wake) has no segment start, so the group begins at its first item.
      const moveFirstItemToRun = (runId: string) => sql`
        UPDATE orchestration_v2_projection_turn_items SET run_id = ${runId},
          payload_json = json_set(payload_json, '$.runId', ${runId})
        WHERE thread_id = ${threadId} AND ordinal = 1`;
      yield* moveFirstItemToRun("run:bounded-sql-history:2");
      const wakeWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.deepEqual(
        wakeWindow.projection.turnItems.map((item) => item.ordinal),
        straddledOrdinals,
      );
      yield* moveFirstItemToRun(sharedRunId);
      // A failed error below the tail still blocks folding for its run. Only the SQL columns
      // change; the row sits below the window, so its payload is never decoded.
      // A steer at 100 starts a later segment, so the error sits below the scan start too.
      const setItem = (ordinal: number, type: string, status: string) => sql`
        UPDATE orchestration_v2_projection_turn_items SET type = ${type}, status = ${status}
        WHERE thread_id = ${threadId} AND ordinal = ${ordinal}`;
      yield* setItem(100, "user_message", "completed");
      yield* setItem(2, "error", "failed");
      const blockedWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isFalse(
        blockedWindow.projection.visibleTurnItems.some((row) => row.item.deferredWork),
      );
      assert.deepEqual(
        blockedWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 1001 - sqlPageLimit + index),
      );
      yield* setItem(2, "command_execution", "completed");
      yield* setItem(100, "command_execution", "completed");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 300 AND 899`;

      // Runless rows below a run that starts after the newest 502 visible rows stay in the window.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET run_id = CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END,
          type = CASE WHEN ordinal = 991 THEN 'user_message' ELSE 'assistant_message' END,
          payload_json = CASE WHEN ordinal = 991
            THEN json_set(payload_json, '$.type', 'user_message', '$.runId', 'run:bounded-sql-history:991',
              '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start',
              '$.messageId', turn_item_id, '$.text', 'Turn 991', '$.attachments', json('[]'))
            ELSE json_set(payload_json, '$.type', 'assistant_message',
              '$.runId', CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END,
              '$.text', 'Working', '$.messageId', turn_item_id, '$.streaming', json('false'))
          END
        WHERE thread_id = ${threadId} AND ordinal > 1`;
      const windowStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const runlessWindow = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            windowStatements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
      // The window read must not grow with history below the newest visible rows. VM steps are
      // deterministic; reading the whole history here cost 65% more steps.
      const copyPath = "file:/thread-window-steps?vfs=memdb";
      {
        using copy = new NodeSqlite.DatabaseSync(copyPath);
        yield* sql`VACUUM INTO ${copyPath}`;
        assert.isNotEmpty(windowStatements);
        const windowSteps = () =>
          windowStatements.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const fullSteps = windowSteps();
        assert.isAbove(fullSteps, 0);
        copy.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 498",
        );
        assert.isAtMost(fullSteps, windowSteps() * 1.1);
      }
      assert.deepEqual(
        runlessWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT }, (_, index) => 499 + index),
      );
      const runlessPage = buildBoundedThreadProjection({
        projection: runlessWindow.projection,
        snapshotSequence: runlessWindow.snapshotSequence,
      });
      assert.isTrue(runlessPage.hasMoreHistory);
      assert.isNotNull(runlessPage.historyCursor);
      // Limits SQLite reads differently from `tailRows` skip the tail bound and match main.
      const windowOrdinalCount = (rowLimit: number) =>
        projectionStore
          .getThreadSnapshotWindow(threadId, { rowLimit, userTurnLimit: 10, deferWork: true })
          .pipe(Effect.map((window) => window.projection.turnItems.length));
      assert.strictEqual(yield* windowOrdinalCount(502.5), THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.inputIntent', 'steer')
        WHERE thread_id = ${threadId} AND ordinal = 991`;
      assert.strictEqual(yield* windowOrdinalCount(-1), 1000);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId},
        type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution', '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal > 1`;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;
      const backgroundWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.lengthOf(backgroundWindow.projection.visibleTurnItems, sqlPageLimit);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;
      // A running run folds nothing, so its newest rows are the window. Reading them must not
      // walk the rest of the turn: 999 commands here, tens of thousands after a day of work.
      const setSharedRunStatus = (status: "running" | "completed") => sql`
        UPDATE orchestration_v2_projection_runs
        SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
        WHERE run_id = ${sharedRunId}`;
      yield* setSharedRunStatus("running");
      // Another thread's rows that carry this run's id must not count toward the tail.
      const foreignThreadId = "thread:bounded-sql-history:foreign";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT turn_item_id || ':foreign', ${foreignThreadId}, run_id, NULL, NULL, NULL,
          NULL, ordinal + 5000, type, status, updated_at, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND ordinal > 400`;
      const liveStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const liveWindow = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            liveStatements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
      assert.deepEqual(
        liveWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 1001 - sqlPageLimit + index),
      );
      {
        const livePath = "file:/thread-window-live-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(livePath);
        yield* sql`VACUUM INTO ${livePath}`;
        const liveSteps = (statements = liveStatements) =>
          statements.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const deleteOrdinals = (from: number, to: number) =>
          copy.exec(
            `DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN ${from} AND ${to}`,
          );
        // Nothing below the newest 502 rows is read to find the tail.
        const fullSteps = liveSteps();
        assert.isAbove(fullSteps, 0);
        deleteOrdinals(2, 498);
        assert.isAtMost(fullSteps, liveSteps() * 1.1);
        // The rows themselves are read only from the newest page, not from all 502.
        const rowStatements = liveStatements.filter(([query]) => query.includes("work_segments"));
        assert.lengthOf(rowStatements, 1);
        const pageSteps = liveSteps(rowStatements);
        deleteOrdinals(499, 900);
        assert.isAtMost(pageSteps, liveSteps(rowStatements) * 1.1);
        // The tail search reads conversation rows from their own index, not past the work rows.
        const tailSearch = liveStatements.find(([query]) => query.includes("visible_tail"));
        assert.isDefined(tailSearch);
        const plan = copy
          .prepare(`EXPLAIN QUERY PLAN ${tailSearch![0]}`)
          .all(...(tailSearch![1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
          .map((row) => String(row.detail));
        assert.isTrue(
          plan.some((detail) => detail.includes("turn_items_conversation_idx")),
          plan.join("\n"),
        );
      }
      const olderLivePage = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
        anchorItemId: TurnItemId.make("turn-item:bounded-sql-history:600"),
      });
      // Rows above the anchor must not set the tail, or the page would start above its end.
      assert.deepEqual(
        olderLivePage.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 601 - sqlPageLimit + index),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${foreignThreadId}`;
      yield* setSharedRunStatus("completed");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:' || ordinal,
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:' || ordinal)
        WHERE thread_id = ${threadId}
      `;
      yield* setNewestTurnType("user_message");

      const tiedIds = [
        TurnItemId.make("turn-item:bounded-sql-history:tie:b"),
        TurnItemId.make("turn-item:bounded-sql-history:tie:a"),
      ];
      for (const id of tiedIds) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          )
          SELECT ${id}, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, 2000, type, status, updated_at,
            json_set(payload_json, '$.id', ${id}, '$.ordinal', 2000)
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${itemId}
        `;
      }
      const tied = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 3 });
      assert.deepEqual(
        tied.projection.turnItems.map((item) => item.id),
        [TurnItemId.make("turn-item:bounded-sql-history:1000"), tiedIds[1], tiedIds[0]],
      );
      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN ${sql.in(tiedIds)}
      `;

      const hiddenRunId = RunId.make("run:bounded-sql-history:hidden-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${hiddenRunId}, ${threadId}, 1001, 'codex', NULL, 'rolled_back', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: hiddenRunId,
            threadId,
            ordinal: 1001,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:hidden-suffix",
            rootNodeId: "node:bounded-sql-history:hidden-suffix",
            activeAttemptId: null,
            status: "rolled_back",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            contextHandoffId: null,
          })}
        )
      `;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 1_001; ordinal <= 1_100; ordinal += 1) {
            const id = `turn-item:bounded-sql-history:hidden:${ordinal}`;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${hiddenRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: hiddenRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "rolled back",
              input: "echo hidden",
              output: "hidden",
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

      const hiddenSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      const hiddenSuffixPage = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: hiddenSuffixSnapshot.projection,
        snapshotSequence: hiddenSuffixSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixPage.projection.visibleTurnItems, 75);
      assert.strictEqual(hiddenSuffixPage.latestLocalTurnOrdinal, 1_100);
      assert.isTrue(hiddenSuffixPage.hasMoreHistory);
      assert.isFalse(
        hiddenSuffixPage.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":hidden:"),
        ),
      );
      const hiddenSuffixCursor = hiddenSuffixPage.historyCursor;
      assert.isNotNull(hiddenSuffixCursor);
      const hiddenSuffixAnchor = TurnItemId.make(decodeThreadHistoryCursor(hiddenSuffixCursor!).si);
      const hiddenSuffixOlderSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        anchorItemId: hiddenSuffixAnchor,
      });
      const hiddenSuffixOlderPage = selectHistoryPageFromCursor({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        items: hiddenSuffixOlderSnapshot.projection.visibleTurnItems,
        cursor: hiddenSuffixCursor!,
        snapshotSequence: hiddenSuffixOlderSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixOlderPage.items, 75);
      assert.isTrue(hiddenSuffixOlderPage.hasMoreHistory);

      const cancelledRunId = RunId.make("run:bounded-sql-history:cancelled-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${cancelledRunId}, ${threadId}, 1002, 'codex', NULL, 'cancelled', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: cancelledRunId,
            threadId,
            ordinal: 1002,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:cancelled-suffix",
            rootNodeId: "node:bounded-sql-history:cancelled-suffix",
            activeAttemptId: null,
            status: "cancelled",
            requestedAt: nowIso,
            startedAt: null,
            completedAt: nowIso,
            contextHandoffId: null,
          })}
        )
      `;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 1_101; ordinal <= 1_200; ordinal += 1) {
            const id = `turn-item:bounded-sql-history:cancelled:${ordinal}`;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'user_message', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              createdBy: "user",
              creationSource: "web",
              id,
              threadId,
              runId: cancelledRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "cancelled queued message",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "user_message",
              messageId: `message:bounded-sql-history:cancelled:${ordinal}`,
              inputIntent: "queued_turn",
              text: "cancelled",
              attachments: [],
            })}
          )
        `;
          }
        }),
      );
      const runlessQueuedId = "turn-item:bounded-sql-history:runless-queued";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${runlessQueuedId}, ${threadId}, NULL, NULL, NULL, NULL, NULL, 1201,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: runlessQueuedId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1201,
            status: "completed",
            title: "runless queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:runless-queued",
            inputIntent: "queued_turn",
            text: "still visible",
            attachments: [],
          })}
        )
      `;
      const laterCancelledId = "turn-item:bounded-sql-history:cancelled:1202";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${laterCancelledId}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, 1202,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: laterCancelledId,
            threadId,
            runId: cancelledRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1202,
            status: "completed",
            title: "later cancelled queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:cancelled:1202",
            inputIntent: "queued_turn",
            text: "cancelled",
            attachments: [],
          })}
        )
      `;
      // A steer that fell back to the queue keeps its queued-turn item while its
      // run waits. End on cancelled for the checks below.
      for (const status of ["queued", "cancelled"] as const) {
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
          WHERE run_id = ${cancelledRunId}
        `;
        const cancelledSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
        });
        const cancelledSuffixPage = buildBoundedThreadProjection({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          projection: cancelledSuffixSnapshot.projection,
          snapshotSequence: cancelledSuffixSnapshot.snapshotSequence,
        });
        assert.strictEqual(cancelledSuffixPage.latestLocalTurnOrdinal, 1_202);
        assert.lengthOf(cancelledSuffixPage.projection.visibleTurnItems, 75);
        assert.isFalse(
          cancelledSuffixPage.projection.visibleTurnItems.some((row) =>
            String(row.sourceItemId).includes(":cancelled:"),
          ),
          status,
        );
        assert.isTrue(
          cancelledSuffixPage.projection.visibleTurnItems.some(
            (row) => row.sourceItemId === runlessQueuedId,
          ),
        );
      }

      // Recovery cancels a run that had started; its delivered queued message stays.
      const setCancelledStartedAt = (startedAt: string | null) => sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.startedAt', ${startedAt})
        WHERE run_id = ${cancelledRunId}
      `;
      yield* setCancelledStartedAt(nowIso);
      const startedCancelledSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isTrue(
        startedCancelledSnapshot.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":cancelled:"),
        ),
      );
      yield* setCancelledStartedAt(null);

      // A steer moves the cancelled queued message outside the window.
      const steeredItemId = "turn-item:bounded-sql-history:steered-output";
      const steeredRunId = RunId.make("run:bounded-sql-history:1000");
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${steeredItemId}, ${threadId}, ${steeredRunId}, NULL, NULL, NULL, NULL, 1203,
          'command_execution', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: steeredItemId,
            threadId,
            runId: steeredRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1203,
            status: "completed",
            title: "steered output",
            input: "echo steered",
            output: "steered",
            exitCode: 0,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "command_execution",
          })}
        )
      `;
      const steeredSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isFalse(
        steeredSnapshot.projection.turnItems.some((item) => item.runId === cancelledRunId),
      );
      const latestRunId = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )?.latestRunId;
      assert.equal(latestRunId, RunId.make("run:bounded-sql-history:1000"));
      assert.isFalse(
        steeredSnapshot.projection.turnItems.some((item) => item.runId === hiddenRunId),
      );
      assert.isTrue(steeredSnapshot.projection.runs.some((run) => run.id === latestRunId));
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${steeredItemId}`;

      const interruptRunId = RunId.make("run:bounded-sql-history:interrupt");
      const interruptNodeId = NodeId.make("node:bounded-sql-history:interrupt");
      const interruptRequestId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-request");
      const interruptResultId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-result");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${interruptRunId}, ${threadId}, 1003, 'codex', 'provider-thread:interrupt', 'completed',
          ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: interruptRunId,
            threadId,
            ordinal: 1003,
            providerInstanceId,
            modelSelection,
            providerThreadId: "provider-thread:interrupt",
            userMessageId: "message:interrupt",
            rootNodeId: interruptNodeId,
            activeAttemptId: "attempt:bounded-sql-history:interrupt",
            status: "completed",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            contextHandoffId: null,
          })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:bounded-sql-history:interrupt', ${threadId}, ${interruptRunId}, 1,
          ${interruptNodeId}, 'codex', ${providerInstanceId}, 'provider-thread:interrupt', NULL,
          'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:bounded-sql-history:interrupt",
            runId: interruptRunId,
            attemptOrdinal: 1,
            rootNodeId: interruptNodeId,
            providerInstanceId,
            providerThreadId: "provider-thread:interrupt",
            providerTurnId: null,
            reason: "initial",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      const insertInterruptItem = (input: {
        id: TurnItemId;
        ordinal: number;
        type: "run_interrupt_request" | "run_interrupt_result";
      }) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${input.id}, ${threadId}, ${interruptRunId}, ${interruptNodeId}, NULL, NULL, NULL,
          ${input.ordinal}, ${input.type}, 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: input.id,
            threadId,
            runId: interruptRunId,
            nodeId: interruptNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: input.ordinal,
            status: "completed",
            title: input.type,
            message: input.type === "run_interrupt_request" ? "Stopping" : "Stopped",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: input.type,
          })}
        )
      `;
      yield* insertInterruptItem({
        id: interruptRequestId,
        ordinal: 1_201,
        type: "run_interrupt_request",
      });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 1_202; ordinal <= 1_281; ordinal += 1) {
            const id = `turn-item:bounded-sql-history:interrupt-filler:${ordinal}`;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "filler",
              input: "echo filler",
              output: "ok",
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
      yield* insertInterruptItem({
        id: interruptResultId,
        ordinal: 1_282,
        type: "run_interrupt_result",
      });

      const interruptSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isTrue(
        interruptSnapshot.projection.turnItems.some((item) => item.id === interruptRequestId),
      );
      assert.isTrue(
        interruptSnapshot.projection.visibleTurnItems.some(
          (row) => row.sourceItemId === interruptResultId,
        ),
      );

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.createdBy', 'agent')
        WHERE thread_id = ${threadId} AND type = 'user_message'
      `;
      const agentPromptId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-filler:1281");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message',
          payload_json = json_set(payload_json,
            '$.type', 'user_message', '$.inputIntent', 'turn_start',
            '$.createdBy', 'agent', '$.creationSource', 'provider',
            '$.messageId', 'message:bounded-sql-history:agent-prompt',
            '$.text', 'Continue the child task', '$.attachments', json('[]'))
        WHERE turn_item_id = ${agentPromptId}
      `;
      const agentWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
      assert.lengthOf(
        agentWindow.projection.visibleTurnItems.filter(
          (row) => row.item.type !== "run_interrupt_request",
        ),
        sqlPageLimit,
      );
      assert.isTrue(
        agentWindow.projection.visibleTurnItems.some((row) => row.sourceItemId === agentPromptId),
      );
    }),
  );

  it.effect("keeps an open question's row in the window after the run kept working", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:open-question-window");
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:open-question-window"),
          title: "Open question window",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 10; ordinal <= 300; ordinal += 1) {
            const id = `turn-item:open-question-window:${ordinal}`;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `command ${ordinal}`,
              input: `echo ${ordinal}`,
              output: "ok",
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
      const requestId = RuntimeRequestId.make("request:open-question-window");
      const nodeId = NodeId.make("node:open-question-window");
      const itemId = TurnItemId.make("turn-item:open-question-window:question");
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:node"),
        type: "node.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: nodeId,
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      const request = {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "message" as const },
        createdAt: now,
        resolvedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:request"),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: request,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:item"),
        type: "turn-item.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: turnItemFixture({
          id: itemId,
          type: "user_input_request",
          threadId,
          runId: null,
          nodeId,
          ordinal: 5,
          status: "waiting",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
          responseMode: "message",
          questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
        }),
      });

      const questionRows = (snapshot: {
        readonly projection: { readonly turnItems: ReadonlyArray<{ readonly id: string }> };
      }) => snapshot.projection.turnItems.filter((item) => item.id === itemId).length;
      const open = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 });
      assert.strictEqual(questionRows(open), 1);
      const bounded = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined, maxItems: 50 },
        projection: open.projection,
        snapshotSequence: open.snapshotSequence,
      });
      assert.strictEqual(questionRows(bounded), 1);
      assert.isFalse(
        bounded.projection.visibleTurnItems.some((row) => row.sourceItemId === itemId),
      );

      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:resolved"),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: { ...request, status: "resolved", resolvedAt: now },
      });
      const answered = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 });
      assert.strictEqual(questionRows(answered), 0);
    }),
  );

  it.effect("pages a whole thread without re-reading its full timeline for every page", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:paged-scrollback");
      const runId = RunId.make("run:paged-scrollback");
      const itemCount = 600;
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:paged-scrollback"),
          title: "Paged scrollback",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${runId}, ${threadId}, 1, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:paged-scrollback",
            rootNodeId: "node:paged-scrollback",
            activeAttemptId: null,
            status: "completed",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            contextHandoffId: null,
          })}
        )
      `;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let ordinal = 0; ordinal < itemCount; ordinal += 1) {
            const id = `turn-item:paged-scrollback:${ordinal}`;
            const message = ordinal % 9 === 0;
            yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            ${message ? "user_message" : "command_execution"}, 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `item ${ordinal}`,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              ...(message
                ? {
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: `message:paged-scrollback:${ordinal}`,
                    inputIntent: "turn_start",
                    text: `Turn ${ordinal}`,
                    attachments: [],
                  }
                : { type: "command_execution", input: "echo", output: "ok", exitCode: 0 }),
            })}
          )
        `;
          }
        }),
      );
      // An unbounded read of every turn item in the thread costs O(thread) per page, so a full
      // scrollback that repeats it on each page is quadratic in thread length.
      const wholeThreadReads = (statements: ReadonlyArray<string>) =>
        statements.filter(
          (statement) =>
            /FROM orchestration_v2_projection_turn_items(\s+AS item)?\s+WHERE (item\.)?thread_id = \?\s*(ORDER BY|$)/.test(
              statement,
            ) && !/\bLIMIT\b/.test(statement),
        ).length;
      const snapshot = yield* projectionStore.getThreadSnapshot(threadId);

      const history = traceSqlStatements();
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: snapshot.projection.visibleTurnItems.at(-1)!.sourceItemId,
        position: itemCount - 1,
        inclusive: true,
      });
      const historyIds: Array<string> = [];
      let historyPages = 0;
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projectionStore
          .getThreadHistoryPage(threadId, cursor, historyPages === 0 ? "absent-target" : undefined)
          .pipe(Effect.withTracer(history.tracer));
        historyIds.push(...page.items.map((row) => String(row.sourceItemId)));
        historyPages += 1;
        cursor = page.hasMoreHistory ? page.nextCursor : null;
      }
      assert.strictEqual(new Set(historyIds).size, itemCount);
      assert.isAtLeast(historyPages, 4);

      const timeline = traceSqlStatements();
      const timelineIds: Array<string> = [];
      let afterPosition = -1;
      let timelinePages = 0;
      for (let hasMore = true; hasMore;) {
        const page = yield* projectionStore
          .getTimelinePage(threadId, { view: "activity", afterPosition, limit: 100 })
          .pipe(Effect.withTracer(timeline.tracer));
        timelineIds.push(...page.items.map((row) => String(row.sourceItemId)));
        afterPosition = page.items.at(-1)?.position ?? afterPosition;
        timelinePages += 1;
        hasMore = page.hasMore;
      }
      assert.strictEqual(new Set(timelineIds).size, itemCount);
      assert.isAtLeast(timelinePages, 4);

      assert.isAtMost(
        wholeThreadReads(history.statements),
        1,
        `getThreadHistoryPage read the whole thread on each of ${historyPages} pages`,
      );
      assert.isAtMost(
        wholeThreadReads(timeline.statements),
        1,
        `getTimelinePage read the whole thread on each of ${timelinePages} pages`,
      );

      // A write to the thread a fork inherits from must reach the fork's next page.
      const forkThreadId = ThreadId.make("thread:paged-scrollback:fork");
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:fork"),
        type: "thread.created",
        threadId: forkThreadId,
        occurredAt: now,
        payload: threadFixture({
          id: forkThreadId,
          projectId: ProjectId.make("project:paged-scrollback"),
          title: "Paged scrollback fork",
          providerInstanceId,
          modelSelection,
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "fork",
            rootThreadId: threadId,
          },
          forkedFrom: { type: "run", threadId, runId },
          createdAt: now,
        }),
      });
      const forkPage = () =>
        projectionStore.getTimelinePage(forkThreadId, { view: "activity", limit: 1 });
      const forkTotal = (yield* forkPage()).totalItems;
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal);
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:late-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        driver,
        occurredAt: now,
        payload: turnItemFixture({
          id: TurnItemId.make("turn-item:paged-scrollback:late"),
          threadId,
          runId,
          nodeId: null,
          ordinal: itemCount,
          status: "completed",
          title: "late",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "command_execution",
          input: "echo",
        }),
      });
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal + 1);

      // Another store instance's write reaches this one only through the committed thread event.
      const directId = "turn-item:paged-scrollback:direct";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${directId}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${itemCount + 1},
          'command_execution', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: directId,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: itemCount + 1,
            status: "completed",
            title: "direct",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "command_execution",
            input: "echo",
          })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:paged-scrollback:direct', 'thread', ${threadId}, 1,
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )
      `;
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal + 2);

      // An agent started this thread, so the snapshot folds no work. Its cursor then names a
      // command that an older page folds into the run's one work group.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = CASE WHEN ordinal = 0 THEN type ELSE 'assistant_message' END,
          payload_json = CASE
            WHEN ordinal = 0 THEN json_set(payload_json, '$.createdBy', 'agent')
            ELSE json_set(payload_json, '$.type', 'assistant_message',
              '$.messageId', turn_item_id, '$.streaming', json('false'))
          END
        WHERE thread_id = ${threadId} AND type = 'user_message'
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:paged-scrollback:agent-started', 'thread', ${threadId}, 2,
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )
      `;
      const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: true,
      });
      const bounded = buildBoundedThreadProjection({
        projection: window.projection,
        snapshotSequence: window.snapshotSequence,
      });
      const loaded = [bounded.projection.visibleTurnItems];
      let earlier = bounded.hasMoreHistory ? bounded.historyCursor : null;
      while (earlier !== null) {
        assert.isBelow(loaded.length, 20);
        const page: OrchestrationV2ThreadHistoryPage = yield* projectionStore.getThreadHistoryPage(
          threadId,
          earlier,
          undefined,
          false,
          "deferred",
        );
        loaded.unshift(page.items);
        earlier = page.hasMoreHistory ? page.nextCursor : null;
      }
      const held = loaded.flat();
      const heldOrdinals = held.map((row) => row.item.ordinal);
      assert.deepEqual(
        heldOrdinals,
        [...new Set(heldOrdinals)].toSorted((left, right) => left - right),
      );
      const folded = held.find((row) => row.item.deferredWork !== undefined)?.item;
      assert.isAbove(folded?.deferredWork?.itemCount ?? 0, 150);
      const everyRow = yield* projectionStore.getTimelinePage(threadId, {
        view: "activity",
        limit: itemCount + 2,
      });
      // Every row is on the client, or is work that the folded row stands for.
      assert.deepEqual(
        everyRow.items
          .filter(
            ({ item }) =>
              !heldOrdinals.includes(item.ordinal) &&
              !(
                item.type === "command_execution" &&
                folded?.deferredWork !== undefined &&
                item.ordinal > folded.ordinal &&
                item.ordinal <= folded.deferredWork.lastOrdinal
              ),
          )
          .map(({ item }) => item.ordinal),
        [],
      );
    }),
  );

  it.effect("a page read from a window equals the page read from the full index", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      // Seeded, so every run builds the same threads.
      let seed = 0x5eed;
      const random = () => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        return seed / 2 ** 32;
      };
      const chance = (probability: number) => random() < probability;
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      let windowReads = 0;
      let foldedGroups = 0;

      for (let round = 0; round < 5; round += 1) {
        const threadId = ThreadId.make(`thread:window-equivalence:${round}`);
        const created = {
          id: EventId.make(`event:window-equivalence:${round}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId: ProjectId.make("project:window-equivalence"),
            title: "Window equivalence",
            providerInstanceId,
            modelSelection,
            createdAt: now,
          }),
        } satisfies Parameters<typeof projectionStore.apply>[0];
        yield* projectionStore.apply(created);
        // The last thread puts three things below a window: a user turn under a hidden queued
        // turn, the start of a long run that folds, and the start of the run before it, which
        // has later rows among the first rows of the long run.
        const windowEdges = round === 4;
        // One run of each kind in a random order, then an active run. Every other thread has
        // one user turn and then only wake turns.
        // The fourth thread is a turn, many rolled-back rows, a late notification of that turn,
        // then 149 one-row turns. A page stops at that notification only if it counts as a turn.
        const kinds =
          round === 3
            ? ["rolled back", "late wake", ...Array.from({ length: 149 }, () => "one row")]
            : windowEdges
              ? ["short", "cancelled queued turn", "folds work", "long fold", "stopped"]
              : [
                  "rolled back",
                  "cancelled queued turn",
                  "held queued turn",
                  "replaced attempt",
                  "stopped",
                  "stopped",
                  "folds work",
                  "folds work",
                  "short",
                  "short",
                  "short",
                ]
                  .map((kind) => ({ kind, order: random() }))
                  .toSorted((left, right) => left.order - right.order)
                  .map(({ kind }) => kind);
        const agentDriven = round === 1;
        const runs: Array<unknown> = [];
        const attempts: Array<unknown> = [];
        const items: Array<unknown> = [];
        const tiedWithHidden: Array<TurnItemId> = [];
        const pageEnds: Array<string> = [];
        let ordinal = 0;
        for (const [index, kind] of [...kinds, "active"].entries()) {
          const run = index + 1;
          const runId = `run:window-equivalence:${round}:${run}`;
          const nodeId = `node:window-equivalence:${round}:${run}`;
          const status =
            kind === "active"
              ? "running"
              : kind === "rolled back"
                ? "rolled_back"
                : kind === "cancelled queued turn"
                  ? "cancelled"
                  : kind === "held queued turn"
                    ? "queued"
                    : kind === "short" && chance(0.5)
                      ? "interrupted"
                      : "completed";
          runs.push({
            id: runId,
            threadId,
            ordinal: run,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: `message:window-equivalence:${round}:${run}`,
            rootNodeId: nodeId,
            activeAttemptId: null,
            status,
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            contextHandoffId: null,
          });
          attempts.push({
            id: `attempt:window-equivalence:${round}:${run}`,
            runId,
            attemptOrdinal: 1,
            rootNodeId: nodeId,
            providerInstanceId,
            providerThreadId: "provider-thread:window-equivalence",
            providerTurnId: null,
            reason: "initial",
            status: kind === "replaced attempt" || chance(0.2) ? "superseded" : "completed",
            startedAt: nowIso,
            completedAt: nowIso,
          });
          // The first row after a rolled-back run shares the ordinal of that run's last row.
          let tie = kinds[index - 1] === "rolled back";
          if (tie)
            tiedWithHidden.push(
              TurnItemId.make(`turn-item:window-equivalence:${round}:${items.length}`),
            );
          const add = (type: string, fields: Record<string, unknown> = {}) => {
            if (ordinal === 0 || !(tie || chance(0.04))) ordinal += 1;
            tie = false;
            items.push({
              id: `turn-item:window-equivalence:${round}:${items.length}`,
              threadId,
              runId,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type,
              ...fields,
            });
          };
          const userMessage = (inputIntent: string) =>
            add("user_message", {
              createdBy: "user",
              creationSource: "web",
              messageId: `message:window-equivalence:${round}:${items.length}`,
              inputIntent,
              text: "Turn",
              attachments: [],
            });
          const notification = () =>
            add("notification", {
              source: { kind: "system" },
              outcome: "completed",
              summary: "Wake",
            });
          const wakes =
            kind === "one row"
              ? run % 10 !== 0
              : windowEdges
                ? ["folds work", "long fold", "stopped"].includes(kind)
                : kind !== "late wake" && (agentDriven ? run > 1 : chance(0.2));
          if (round === 3 && kind === "active")
            pageEnds.push(`turn-item:window-equivalence:${round}:${items.length}`);
          if (wakes) notification();
          else
            userMessage(
              kind === "cancelled queued turn" || kind === "held queued turn"
                ? "queued_turn"
                : "turn_start",
            );
          // A stopped run never folds, so it is long enough for page ends to fall inside it.
          const work =
            kind === "late wake"
              ? 420 + Math.floor(random() * 40)
              : kind === "stopped"
                ? 320 + Math.floor(random() * 60)
                : kind === "folds work"
                  ? 155 + Math.floor(random() * 60)
                  : kind === "long fold"
                    ? 300
                    : kind === "one row"
                      ? 0
                      : Math.floor(random() * 30);
          for (let row = 0; row < work; row += 1) {
            // The first rows of a long fold and the work of a late wake belong to the run before.
            const owner =
              (kind === "long fold" && row < 140) || kind === "late wake"
                ? {
                    runId: `run:window-equivalence:${round}:${run - 1}`,
                    nodeId: `node:window-equivalence:${round}:${run - 1}`,
                  }
                : {};
            if (chance(0.5))
              add("command_execution", { input: "echo", output: "ok", exitCode: 0, ...owner });
            else add("reasoning", { text: "", streaming: false, ...owner });
            // A reply deep in a stopped run: a page that ends on it has enough work below it
            // to fold, and only the stop request above it says that it does not.
            const reply = kind === "stopped" && row === 200;
            if (reply) pageEnds.push(`turn-item:window-equivalence:${round}:${items.length}`);
            // With these replies, the part of a long fold in one window is too small to fold,
            // and a shown row lies below the notification of a late wake.
            const replies = kind === "long fold" || kind === "late wake";
            if (reply || (replies && row % 5 === 0) || chance(0.02))
              add("assistant_message", {
                messageId: `message:window-equivalence:${round}:${items.length}`,
                text: "Reply",
                streaming: false,
              });
            // A late wake has no other input above its turn start.
            if (chance(0.01) && kind !== "late wake") notification();
            if (chance(0.004) && !agentDriven && !windowEdges && kind !== "late wake")
              userMessage("steer");
          }
          if (kind === "late wake") notification();
          if (kind === "stopped") add("run_interrupt_request", { message: "Stop" });
          if (kind === "replaced attempt" || (kind === "stopped" && chance(0.5)))
            add("run_interrupt_result", { message: "Stopped" });
          if (kind === "short" && chance(0.3))
            add("error", {
              status: "failed",
              failure: { class: "unknown", message: "Failed", code: null, retryable: false },
            });
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.ordinal'), 'codex',
            NULL, json_extract(value, '$.status'), ${nowIso}, ${nowIso}, value
          FROM json_each(${encodeUnknownJsonString(runs)})`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
            provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'), 1,
            json_extract(value, '$.rootNodeId'), ${providerInstanceId}, ${providerInstanceId},
            json_extract(value, '$.providerThreadId'), NULL, json_extract(value, '$.status'), value
          FROM json_each(${encodeUnknownJsonString(attempts)})`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'),
            json_extract(value, '$.nodeId'), NULL, NULL, NULL, json_extract(value, '$.ordinal'),
            json_extract(value, '$.type'), json_extract(value, '$.status'), ${nowIso}, value
          FROM json_each(${encodeUnknownJsonString(items)})`;

        // Applying an event drops the thread's cached index, as each event of a run does, so
        // each of these reads a window.
        const requests: Array<{
          readonly read: Effect.Effect<unknown, ProjectionStore.ProjectionStoreV2Error>;
          readonly page: unknown;
        }> = [];
        const windowed = <A>(read: Effect.Effect<A, ProjectionStore.ProjectionStoreV2Error>) =>
          Effect.gen(function* () {
            yield* projectionStore.apply(created);
            spans.length = 0;
            const page = yield* read.pipe(Effect.withTracer(tracer));
            if (spans.includes("ProjectionStore.readTimelineWindow")) windowReads += 1;
            requests.push({ read, page });
            return page;
          });
        const history = (
          cursor: string,
          throughEntryId?: string,
          conversationOnly?: boolean,
          workMode?: "deferred" | "work",
        ) =>
          projectionStore.getThreadHistoryPage(
            threadId,
            cursor,
            throughEntryId,
            conversationOnly,
            workMode,
          );
        const timeline = (options: ProjectionStore.ProjectionTimelinePageOptions) =>
          projectionStore.getTimelinePage(threadId, options);

        const { totalItems } = yield* windowed(timeline({ limit: 0 }));
        const newest = (yield* windowed(
          timeline({ view: "activity", afterPosition: totalItems - 2, limit: 1 }),
        )).items[0]!;
        const firstCursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: newest.sourceItemId,
          position: newest.position,
        });
        const groups = new Map<string, string>();
        for (const [conversationOnly, workMode] of [
          [false, "deferred"],
          [false, undefined],
          [true, undefined],
        ] as const) {
          for (let cursor: string | null = firstCursor; cursor !== null;) {
            const page: OrchestrationV2ThreadHistoryPage = yield* windowed(
              history(cursor, undefined, conversationOnly, workMode),
            );
            for (const { item } of page.items)
              if (item.deferredWork !== undefined) groups.set(item.id, item.deferredWork.cursor);
            cursor = page.nextCursor;
          }
        }
        for (const sourceItemId of pageEnds) {
          const cursor = encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId,
            position: 0,
          });
          yield* windowed(history(cursor, undefined, false, "deferred"));
        }
        foldedGroups += groups.size;
        for (const [anchorId, groupCursor] of groups) {
          for (let cursor: string | null = groupCursor; cursor !== null;)
            cursor = (yield* windowed(history(cursor, anchorId, false, "work"))).nextCursor;
        }
        for (const view of ["messages", "activity"] as const) {
          for (const afterPosition of [-1, Math.floor(totalItems / 3), totalItems - 5])
            yield* windowed(timeline({ view, afterPosition, limit: 20 }));
          for (const beforePosition of [
            Number.POSITIVE_INFINITY,
            Math.floor(totalItems / 3),
            totalItems - 5,
          ])
            yield* windowed(timeline({ view, beforePosition, limit: 20 }));
          yield* windowed(timeline({ view, afterPosition: 3, beforePosition: 40, limit: 20 }));
        }
        for (const itemId of [newest.sourceItemId, ...tiedWithHidden])
          yield* windowed(timeline({ itemId, limit: 1 }));

        // An attachment lookup and a jump to an entry read the full index and leave it cached,
        // so the same requests now come from it.
        yield* timeline({ attachmentId: "absent", limit: 1 });
        yield* history(firstCursor, "absent", false, "deferred");
        spans.length = 0;
        for (const { read, page } of requests)
          assert.deepEqual(yield* read.pipe(Effect.withTracer(tracer)), page);
        assert.notInclude(spans, "ProjectionStore.readTimelineWindow");
      }
      assert.isAtLeast(foldedGroups, 2);
      assert.isAbove(windowReads, 60);
    }),
  );

  it.effect("scopes actionable provider state to the requested bounded thread", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:bounded-provider-scope");
      const targetThreadId = ThreadId.make("thread:bounded-provider-scope:target");
      const unrelatedThreadId = ThreadId.make("thread:bounded-provider-scope:unrelated");
      const makeThread = (threadId: ThreadId) =>
        threadFixture({
          createdBy: "user" as const,
          creationSource: "web" as const,
          id: threadId,
          projectId,
          title: String(threadId),
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdAt: now,
        });
      for (const threadId of [targetThreadId, unrelatedThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:thread:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
        const sessionId = ProviderSessionId.make(`provider-session:${threadId}`);
        const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:session:${threadId}`),
          type: "provider-session.attached",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver,
            providerInstanceId,
            status: "running",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:provider-thread:${threadId}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          occurredAt: now,
          payload: providerThreadFixture({
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: sessionId,
            appThreadId: threadId,
            status: "active",
            createdAt: now,
          }),
        });
      }

      const snapshot = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 10,
      });

      assert.deepEqual(
        snapshot.projection.providerSessions.map((session) => session.id),
        [ProviderSessionId.make(`provider-session:${targetThreadId}`)],
      );
      assert.deepEqual(
        snapshot.projection.providerThreads.map((thread) => thread.id),
        [ProviderThreadId.make(`provider-thread:${targetThreadId}`)],
      );
    }),
  );

  it.effect("reads a run's turn-start items by thread and run, not by walking thread history", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:turn-start-items");
      const otherThreadId = ThreadId.make("thread:turn-start-items:other");
      const selectedRunId = RunId.make("run:turn-start-items:selected");
      const emptyRunId = RunId.make("run:turn-start-items:empty");
      const siblingRunId = RunId.make("run:turn-start-items:sibling");

      for (const id of [threadId, otherThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:${id}:created`),
          type: "thread.created",
          threadId: id,
          occurredAt: now,
          payload: threadFixture({
            id,
            projectId: ProjectId.make("project:turn-start-items"),
            title: id,
            providerInstanceId,
            modelSelection,
            createdAt: now,
          }),
        });
      }
      for (const [ordinal, runId] of [selectedRunId, emptyRunId, siblingRunId].entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal + 1}, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
            ${encodeUnknownJsonString({
              id: runId,
              threadId,
              ordinal: ordinal + 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: `message:${runId}`,
              rootNodeId: `node:${runId}`,
              activeAttemptId: null,
              status: "completed",
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              contextHandoffId: null,
            })}
          )
        `;
      }

      const insertItem = (
        id: string,
        itemThreadId: ThreadId,
        runId: string | null,
        ordinal: number,
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${itemThreadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: itemThreadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: id,
              input: "echo",
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      const addHistory = (from: number, to: number) => sql`
        WITH RECURSIVE history(position) AS (
          SELECT ${from} UNION ALL SELECT position + 1 FROM history WHERE position < ${to}
        )
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT 'item:turn-start-items:history:' || position, ${threadId},
          'run:turn-start-items:history:' || (position % 100), NULL, NULL, NULL, NULL, position,
          'command_execution', 'completed', ${nowIso},
          json_object(
            'id', 'item:turn-start-items:history:' || position,
            'threadId', ${threadId},
            'runId', 'run:turn-start-items:history:' || (position % 100),
            'nodeId', NULL, 'providerThreadId', NULL, 'providerTurnId', NULL,
            'nativeItemRef', NULL, 'parentItemId', NULL, 'ordinal', position,
            'status', 'completed', 'title', 'history', 'input', 'echo', 'output', 'ok',
            'exitCode', 0, 'startedAt', ${nowIso}, 'completedAt', ${nowIso},
            'updatedAt', ${nowIso}, 'type', 'command_execution'
          )
        FROM history
      `;

      // Twelve ordinals with two items each, inserted in reverse id order.
      const selectedIds: Array<string> = [];
      for (let slot = 1; slot <= 12; slot += 1) {
        for (const suffix of ["b", "a"]) {
          yield* insertItem(
            `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:${suffix}`,
            threadId,
            selectedRunId,
            slot * 100,
          );
        }
        selectedIds.push(
          `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:a`,
          `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:b`,
        );
      }
      yield* insertItem("item:turn-start-items:no-run", threadId, null, 100);
      yield* insertItem("item:turn-start-items:sibling:1", threadId, siblingRunId, 100);
      yield* insertItem("item:turn-start-items:sibling:2", threadId, siblingRunId, 101);
      yield* insertItem("item:turn-start-items:other-thread:b", otherThreadId, selectedRunId, 100);
      yield* insertItem("item:turn-start-items:other-thread:a", otherThreadId, selectedRunId, 100);

      const readItems = Effect.fn("readTurnStartItems")(function* (
        readThreadId: ThreadId,
        readRunId: RunId,
      ) {
        const { statements, tracer } = traceSqlStatements();
        const context = yield* projectionStore
          .getTurnStartContext(readThreadId, readRunId)
          .pipe(Effect.withTracer(tracer));
        const lookups = statements.filter((statement) =>
          statement.includes("FROM orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lookups, 1);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${lookups[0]}`,
          [readThreadId, readRunId],
        )).map((row) => row.detail);
        return { ids: context.turnItems.map((item) => item.id), plan };
      });

      const lookupPlans: Array<ReadonlyArray<string>> = [];
      for (const [from, to] of [
        [1, 1_000],
        [1_001, 10_000],
      ] as const) {
        yield* addHistory(from, to);
        const { ids, plan } = yield* readItems(threadId, selectedRunId);
        assert.deepEqual(ids, selectedIds);
        lookupPlans.push(plan);
      }

      assert.deepEqual((yield* readItems(threadId, emptyRunId)).ids, []);
      assert.deepEqual(
        (yield* readItems(threadId, RunId.make("run:turn-start-items:missing"))).ids,
        [],
      );
      assert.deepEqual((yield* readItems(threadId, siblingRunId)).ids, [
        "item:turn-start-items:sibling:1",
        "item:turn-start-items:sibling:2",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, selectedRunId)).ids, [
        "item:turn-start-items:other-thread:a",
        "item:turn-start-items:other-thread:b",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, siblingRunId)).ids, []);

      for (const plan of lookupPlans) {
        const lookup = plan.filter((detail) =>
          detail.includes("orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lookup, 1);
        assert.match(
          lookup[0]!,
          /^SEARCH .*\((?:thread_id=\? AND )?run_id=\?(?: AND thread_id=\?)?\)$/,
        );
      }
    }),
  );

  it.effect(
    "a turn start reads a long thread's deferred commands, routable tasks and fork by index",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("turn-start-commands");
        const runId = RunId.make("run:turn-start-commands:rolled-back");
        const created = yield* DateTime.now;
        const nowIso = DateTime.formatIso(created);
        const message = (id: string, role: "user" | "assistant", text: string, minutes: number) =>
          projectionStore.apply({
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: created,
            payload: messageFixture({
              id: MessageId.make(id),
              threadId,
              role,
              text,
              createdAt: DateTime.add(created, { minutes }),
            }),
          });
        yield* message("message:turn-start-commands:rolled-back", "user", "Own prompt", 5);
        yield* message("message:turn-start-commands:compact", "user", "\u00a0 /Compact\n", 1);
        yield* message("message:turn-start-commands:goal", "user", "/goal ship it", 2);
        yield* message("message:turn-start-commands:plain", "user", "Plain prompt", 3);
        yield* message("message:turn-start-commands:later", "user", "/compact later", 4);
        yield* message("message:turn-start-commands:assistant", "assistant", "/compact", 6);

        const otherThreadId = ThreadId.make("thread:other");
        const transfer = (id: string, type: "fork" | "merge_back") =>
          projectionStore.apply({
            id: EventId.make(`event:${id}`),
            type: "context-transfer.created",
            threadId,
            occurredAt: created,
            payload: {
              id: ContextTransferId.make(id),
              type,
              sourceThreadId: otherThreadId,
              targetThreadId: threadId,
              sourcePoint: { threadId: otherThreadId },
              basePoint: null,
              sourceProviderInstanceId: providerInstanceId,
              targetProviderInstanceId: providerInstanceId,
              targetRunId: null,
              status: "pending",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: created,
              updatedAt: created,
              consumedAt: null,
            },
          });
        yield* transfer("transfer:turn-start-commands:fork", "fork");
        yield* transfer("transfer:turn-start-commands:referenced", "merge_back");
        yield* projectionStore.apply({
          id: EventId.make("event:turn-start-commands:handoff"),
          type: "context-handoff.updated",
          threadId,
          occurredAt: created,
          payload: {
            id: ContextHandoffId.make("handoff:turn-start-commands"),
            transferId: ContextTransferId.make("transfer:turn-start-commands:referenced"),
            threadId,
            targetRunId: runId,
            fromProviderThreadIds: [],
            toProviderThreadId: ProviderThreadId.make("provider-thread:turn-start-commands"),
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            status: "ready",
            summaryMessageId: null,
            summaryText: "Summary",
            createdByProviderInstanceId: providerInstanceId,
            createdAt: created,
            updatedAt: created,
          },
        });
        const nativeId = NodeId.make("subagent:turn-start-commands:native");
        yield* projectionStore.apply({
          id: EventId.make("event:turn-start-commands:native"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: nativeId,
          driver,
          providerInstanceId,
          occurredAt: created,
          payload: subagentFixture({
            id: nativeId,
            threadId,
            runId,
            parentNodeId: NodeId.make("node:turn-start-commands:rolled-back"),
            status: "completed",
            startedAt: created,
            completedAt: created,
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId,
            prompt: "Do the work",
            title: "native",
            completionDelivery: { state: "delivered", observedByRunId: null },
            updatedAt: created,
          }),
        });
        yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
          payload_json
        ) VALUES
          ('subagent:turn-start-commands:delegated', ${threadId}, NULL, 'node', 'codex',
           'app_owned', 'completed', ${nowIso}, '{}'),
          ('subagent:turn-start-commands:running', ${threadId}, NULL, 'node', 'codex',
           'provider_native', 'running', ${nowIso}, '{}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
          payload_json
        ) VALUES
          ('transfer:turn-start-commands:result', 'thread:other', ${threadId},
           'subagent_result', 'consumed', ${nowIso}, '{}'),
          ('transfer:turn-start-commands:other-fork', ${threadId}, 'thread:other',
           'fork', 'pending', ${nowIso}, '{}')
      `;

        const { statements, tracer } = traceSqlStatements();
        const context = yield* projectionStore
          .getTurnStartContext(threadId, runId)
          .pipe(Effect.withTracer(tracer));
        assert.deepEqual(
          context.messages.map((item) => item.id),
          [
            "message:turn-start-commands:compact",
            "message:turn-start-commands:goal",
            "message:turn-start-commands:later",
            "message:turn-start-commands:rolled-back",
          ],
        );
        assert.deepEqual(
          context.subagents.map((task) => task.id),
          [nativeId],
        );
        assert.deepEqual(
          context.contextTransfers.map((item) => item.id),
          ["transfer:turn-start-commands:fork", "transfer:turn-start-commands:referenced"],
        );

        const planOf = Effect.fn("planOf")(function* (table: string) {
          const statement = statements.find((query) =>
            query.includes(`FROM orchestration_v2_projection_${table}`),
          )!;
          const params = Array.from({ length: statement.split("?").length - 1 }, () => threadId);
          return (yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${statement}`,
            params,
          )).map((row) => row.detail);
        });
        for (const [table, index] of [
          ["messages", "orchestration_v2_projection_messages_deferred_command_idx"],
          ["subagents", "orchestration_v2_projection_subagents_routable_idx"],
          ["context_transfers", "orchestration_v2_projection_context_transfers_fork_idx"],
        ] as const) {
          const plan = yield* planOf(table);
          assert.isTrue(
            plan.some((detail) => detail.includes(index)),
            `${table}\n${plan.join("\n")}`,
          );
        }
      }),
  );
});
