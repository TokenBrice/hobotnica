import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2DomainEventJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@hobotnica/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import {
  LIVE_STREAM_MAX_ITEMS,
  LiveStreamBufferError,
} from "../orchestration-v2/LiveStreamBudget.ts";
import { PersistenceDecodeError } from "./Errors.ts";
import { toShellApplicationEvent } from "../orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqliteTestkit from "./Sqlite.testkit.ts";
import {
  events as testEvents,
  messageFixture,
  subagentFixture,
  threadFixture,
  turnItemFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);
const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);

const layerTest = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqliteTestkit.layerMemoryFreshMigrations),
);
const layer = it.layer(layerTest);

layer("OrchestrationEventStore", (it) => {
  it.effect("retains only shell metadata from oversized replay and live application events", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const afterSequence = yield* store.latestApplicationSequence;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:large-shell-body");
      const input = "x".repeat(9 * 1024 * 1024);
      const event: OrchestrationV2DomainEvent = testEvents.turnItemUpdated({
        id: "event:large-shell-body:replay",
        occurredAt: now,
        payload: turnItemFixture({
          id: TurnItemId.make("tool:large-shell-body"),
          type: "command_execution",
          threadId,
          runId: null,
          nodeId: null,
          ordinal: 1,
          status: "running",
          title: "Large command",
          input,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }),
      });
      const [replayed] = yield* store.appendAgentEvents({ events: [event] });
      const pull = yield* Stream.toPull(
        store.streamProjectedApplicationEvents({
          afterSequence,
          project: toShellApplicationEvent,
        }),
      );
      assert.deepEqual(yield* pull, [{ sequence: replayed!.sequence, event: { threadId } }]);
      const [live] = yield* store.appendAgentEvents({
        events: [
          {
            ...event,
            id: EventId.make("event:large-shell-body:live"),
            payload: { ...event.payload, status: "completed", completedAt: now },
          },
        ],
      });
      yield* store.publishCommitted([live!]);
      assert.deepEqual(yield* pull, [{ sequence: live!.sequence, event: { threadId } }]);
      const durable = yield* store
        .readAgentEvents({ threadId, afterSequence })
        .pipe(Stream.runCollect);
      assert.lengthOf(durable, 2);
      for (const stored of durable) {
        assert.equal(stored.event.type, "turn-item.updated");
        if (stored.event.type !== "turn-item.updated") return;
        assert.equal(stored.event.payload.type, "command_execution");
        if (stored.event.payload.type !== "command_execution") return;
        assert.equal(stored.event.payload.input, input);
      }
    }),
  );

  it.effect("stores an unchanged subagent prompt once and replays it on every update", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const afterSequence = yield* store.latestApplicationSequence;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:subagent-prompt");
      const id = NodeId.make("node:subagent-prompt");
      const driver = ProviderDriverKind.make("claudeAgent");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const prompt = "Audit the repository. 🦊 ".repeat(200);
      const subagent = (index: number, progress: string, nextPrompt = prompt) =>
        ({
          id: EventId.make(`event:subagent-prompt:subagent:${index}`),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: subagentFixture({
            id,
            threadId,
            runId: null,
            parentNodeId: NodeId.make("node:subagent-prompt-parent"),
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId,
            nativeTaskRef: { driver, nativeId: "subagent-prompt", strength: "strong" },
            prompt: nextPrompt,
            progress,
            title: "Audit",
            status: "running",
            startedAt: now,
            updatedAt: now,
          }),
        }) satisfies OrchestrationV2DomainEvent;
      const item = (index: number, progress: string, nextPrompt = prompt) =>
        ({
          id: EventId.make(`event:subagent-prompt:item:${index}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make("item:subagent-prompt"),
            type: "subagent",
            threadId,
            runId: null,
            nodeId: null,
            ordinal: 1,
            status: "running",
            title: "Audit",
            subagentId: id,
            origin: "provider_native",
            driver,
            providerInstanceId,
            childThreadId: null,
            prompt: nextPrompt,
            progress,
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          }),
        }) satisfies OrchestrationV2DomainEvent;
      const events = [
        subagent(0, "Reading files"),
        item(0, "Reading files"),
        subagent(1, "Running tests"),
        item(1, "Running tests"),
        subagent(2, "Writing report"),
        item(2, "Writing report"),
        subagent(3, "Retrying", "Audit again."),
        item(3, "Retrying", "Audit again."),
      ];
      const appended = yield* store.appendAgentEvents({ events });
      assert.strictEqual(appended[2]!.event, events[2]);

      const stored = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events
        WHERE stream_id = ${threadId} ORDER BY sequence ASC
      `;
      assert.deepEqual(
        stored.map((row) => row.payload_json.includes(prompt)),
        [true, true, false, false, false, false, false, false],
      );
      const replayed = yield* store
        .readAgentEvents({ threadId, afterSequence })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        replayed.map((entry) => entry.event),
        events,
      );
      const stats = yield* store.getAgentReplayStats({
        threadId,
        afterSequence,
        throughSequence: yield* store.latestApplicationSequence,
        maxEvents: events.length,
      });
      const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
      let expectedBytes = 0;
      for (const event of events) {
        const encoded = yield* encode(event);
        expectedBytes += Buffer.byteLength(JSON.stringify(encoded.payload));
      }
      assert.equal(stats.rawPayloadBytes, expectedBytes);
      const applicationStats = yield* store.getReplayStats({
        afterSequence,
        throughSequence: yield* store.latestApplicationSequence,
      });
      assert.equal(applicationStats.rawPayloadBytes, expectedBytes);
    }),
  );

  it.effect("stores the full subagent prompt when its hint row was rolled back", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const afterSequence = yield* store.latestApplicationSequence;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:subagent-rollback");
      const event = {
        id: EventId.make("event:subagent-rollback"),
        type: "subagent.updated",
        threadId,
        occurredAt: now,
        payload: subagentFixture({
          id: NodeId.make("node:subagent-rollback"),
          threadId,
          runId: null,
          parentNodeId: NodeId.make("node:subagent-rollback-parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          prompt: "Audit the repository. ".repeat(200),
          progress: "Reading files",
          title: "Audit",
          status: "running",
          startedAt: now,
          updatedAt: now,
        }),
      } satisfies OrchestrationV2DomainEvent;
      const rolledBack = yield* sql
        .withTransaction(
          store
            .appendAgentEvents({ events: [event] })
            .pipe(Effect.andThen(Effect.fail("rollback"))),
        )
        .pipe(Effect.flip);
      assert.equal(rolledBack, "rollback");
      const rowsAfterRollback = yield* sql`
        SELECT sequence FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      assert.deepEqual(rowsAfterRollback, []);

      const events = [event, { ...event, id: EventId.make("event:subagent-after-rollback") }];
      const appended = yield* store.appendAgentEvents({ events });
      assert.deepEqual(
        appended.map((entry) => entry.event),
        events,
      );
      const stored = yield* sql<{
        readonly prompt: string | null;
        readonly prompt_sequence: number | null;
      }>`
        SELECT json_extract(payload_json, '$.prompt') AS prompt,
          json_extract(payload_json, '$.promptSequence') AS prompt_sequence
        FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
      `;
      assert.deepEqual(stored, [
        { prompt: event.payload.prompt, prompt_sequence: null },
        { prompt: "", prompt_sequence: appended[0]!.sequence },
      ]);
      const replayed = yield* store.readAgentEvents({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(replayed, appended);
      const applicationEvents = yield* store
        .readApplicationEvents({
          afterSequence,
          throughSequence: appended[1]!.sequence,
        })
        .pipe(Stream.runCollect);
      assert.deepEqual(applicationEvents, [...appended]);
    }),
  );

  it.effect("never anchors a prompt to another thread's row at a rolled-back sequence", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const prompt = "Review the shared module. ".repeat(200);
      const subagentEvent = (name: string, revision: string) => {
        const threadId = ThreadId.make(`thread:reused-sequence:${name}`);
        return {
          id: EventId.make(`event:reused-sequence:${name}:${revision}`),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: subagentFixture({
            // Both threads name the subagent alike, so only the thread tells their rows apart.
            id: NodeId.make("node:reused-sequence"),
            threadId,
            runId: null,
            parentNodeId: NodeId.make("node:reused-sequence-parent"),
            origin: "provider_native",
            createdBy: "agent",
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            prompt,
            progress: revision,
            title: "Review",
            status: "running",
            startedAt: now,
            updatedAt: now,
          }),
        } satisfies OrchestrationV2DomainEvent;
      };
      let rolledBackSequence = 0;
      yield* sql
        .withTransaction(
          store.appendAgentEvents({ events: [subagentEvent("a", "rolled back")] }).pipe(
            Effect.tap(([entry]) =>
              Effect.sync(() => {
                rolledBackSequence = entry!.sequence;
              }),
            ),
            Effect.andThen(Effect.fail("rollback")),
          ),
        )
        .pipe(Effect.flip);
      const [other] = yield* store.appendAgentEvents({ events: [subagentEvent("b", "first")] });
      // Without this reuse the stale anchor would have no row to match.
      assert.equal(other!.sequence, rolledBackSequence);

      const first = subagentEvent("a", "first");
      const appended = yield* store.appendAgentEvents({
        events: [first, subagentEvent("a", "second")],
      });
      const rows = yield* sql<{
        readonly prompt: string;
        readonly prompt_sequence: number | null;
      }>`
        SELECT json_extract(payload_json, '$.prompt') AS prompt,
          json_extract(payload_json, '$.promptSequence') AS prompt_sequence
        FROM orchestration_events WHERE stream_id = ${first.threadId} ORDER BY sequence
      `;
      assert.deepEqual(rows, [
        { prompt, prompt_sequence: null },
        { prompt: "", prompt_sequence: appended[0]!.sequence },
      ]);
      const replayed = yield* store
        .readAgentEvents({ threadId: first.threadId })
        .pipe(Stream.runCollect);
      assert.deepEqual(replayed, appended);
    }),
  );

  it.effect(
    "sweeps superseded streaming snapshots on final commit while preserving promptSequence anchors",
    () =>
      Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:streaming-sweep");
        const messageId = MessageId.make("msg:streaming-sweep");
        const otherMessageId = MessageId.make("msg:streaming-other");
        const turnItemId = TurnItemId.make("item:streaming-sweep");
        const driver = ProviderDriverKind.make("claudeAgent");
        const providerInstanceId = ProviderInstanceId.make("claudeAgent");

        const messageStreamingEvents: Array<OrchestrationV2DomainEvent> = Array.from(
          { length: 50 },
          (_, index) =>
            testEvents.messageUpdated({
              id: `event:stream-msg:${index}`,
              occurredAt: now,
              payload: messageFixture({
                createdBy: "agent",
                creationSource: "provider",
                id: messageId,
                threadId,
                role: "assistant",
                text: `chunk-${index} `.repeat(20),
                streaming: true,
                createdAt: now,
              }),
            }),
        );
        const unrelatedStreamingMessage: OrchestrationV2DomainEvent = testEvents.messageUpdated({
          id: "event:stream-msg:other",
          occurredAt: now,
          payload: messageFixture({
            createdBy: "agent",
            creationSource: "provider",
            id: otherMessageId,
            threadId,
            role: "assistant",
            text: "other message still streaming",
            streaming: true,
            createdAt: now,
          }),
        });
        const turnItemStreamingEvents: Array<OrchestrationV2DomainEvent> = Array.from(
          { length: 50 },
          (_, index) =>
            testEvents.turnItemUpdated({
              id: `event:stream-item:${index}`,
              occurredAt: now,
              payload: turnItemFixture({
                id: turnItemId,
                threadId,
                runId: null,
                nodeId: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "assistant_message",
                messageId,
                text: `item-chunk-${index} `.repeat(20),
                streaming: true,
              }),
            }),
        );

        const appendedMsgChunks = yield* store.appendAgentEvents({
          events: [...messageStreamingEvents, unrelatedStreamingMessage],
        });
        const appendedItemChunks = yield* store.appendAgentEvents({
          events: turnItemStreamingEvents,
        });

        // Pin one streaming turn-item row as a promptSequence anchor to prove sweep preserves anchors.
        const anchorSequence = appendedItemChunks[10]!.sequence;
        const anchoredPrompt = "Anchored prompt preserved across streaming sweep.";
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_set(payload_json, '$.prompt', ${anchoredPrompt})
          WHERE sequence = ${anchorSequence}
        `;
        const borrowerPayload = JSON.stringify({
          id: NodeId.make("subagent:anchor-borrower"),
          threadId,
          runId: null,
          parentNodeId: NodeId.make("node:anchor-parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "",
          promptSequence: anchorSequence,
          progress: "Working",
          title: "Anchored",
          model: null,
          status: "running",
          result: null,
          startedAt: DateTime.formatIso(now),
          completedAt: null,
          updatedAt: DateTime.formatIso(now),
        });
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'event:stream-sweep:borrower', 'thread', ${threadId},
            (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
            'subagent.updated', ${DateTime.formatIso(now)}, 'provider', ${borrowerPayload}, '{}', 2
          )
        `;

        const finalMessageEvent: OrchestrationV2DomainEvent = testEvents.messageUpdated({
          id: "event:stream-msg:final",
          occurredAt: now,
          payload: messageFixture({
            createdBy: "agent",
            creationSource: "provider",
            id: messageId,
            threadId,
            role: "assistant",
            text: "Final complete assistant message.",
            createdAt: now,
          }),
        });
        const finalTurnItemEvent: OrchestrationV2DomainEvent = testEvents.turnItemUpdated({
          id: "event:stream-item:final",
          occurredAt: now,
          payload: turnItemFixture({
            id: turnItemId,
            threadId,
            runId: null,
            nodeId: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId,
            text: "Final complete assistant turn item.",
            streaming: false,
          }),
        });

        assert.lengthOf(appendedMsgChunks, 51);
        const lookups: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
        yield* store.appendAgentEvents({ events: [finalMessageEvent, finalTurnItemEvent] }).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const compiled = statement.compile();
            if (compiled[0].includes("SELECT DISTINCT CASE WHEN json_valid(payload_json)")) {
              lookups.push(compiled);
            }
            return Effect.succeed(statement);
          }),
        );
        assert.lengthOf(lookups, 2);
        for (const [query, params] of lookups) {
          const plan = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${query}`,
            params,
          );
          assert.match(
            plan.map((row) => row.detail).join("\n"),
            /SEARCH orchestration_events USING (?:COVERING )?INDEX orchestration_events_prompt_references_idx/,
          );
        }

        const remaining = yield* sql<{ readonly event_id: string; readonly sequence: number }>`
          SELECT event_id, sequence FROM orchestration_events
          WHERE stream_id = ${threadId}
          ORDER BY sequence ASC
        `;
        assert.deepEqual(
          remaining.map((row) => row.event_id),
          [
            "event:stream-msg:other",
            "event:stream-item:10",
            "event:stream-sweep:borrower",
            "event:stream-msg:final",
            "event:stream-item:final",
          ],
        );

        // Replay restores the borrowed prompt from the preserved anchor and returns final text intact.
        const replayed = yield* store.readAgentEvents({ threadId }).pipe(Stream.runCollect);
        const replayedEvents = Array.from(replayed, (entry) => entry.event);
        const borrower = replayedEvents.find((entry) => entry.type === "subagent.updated");
        assert.isDefined(borrower);
        if (borrower?.type === "subagent.updated") {
          assert.equal(borrower.payload.prompt, anchoredPrompt);
        }
        const finalMsg = replayedEvents.find(
          (entry) => entry.type === "message.updated" && entry.payload.id === messageId,
        );
        assert.isDefined(finalMsg);
        if (finalMsg?.type === "message.updated") {
          assert.equal(finalMsg.payload.streaming, false);
          assert.equal(finalMsg.payload.text, "Final complete assistant message.");
        }
      }),
  );

  it.effect(
    "seeks streaming snapshots when finalizing after 5,000 non-streaming rows and a malformed row",
    () =>
      Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const threadId = ThreadId.make("thread:streaming-sweep-indexed");
        const messageId = MessageId.make("msg:streaming-indexed");

        // Seed 5,000 non-streaming historical rows on the same thread inside a single transaction.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 5_000; i += 1) {
              yield* sql`
                INSERT INTO orchestration_events (
                  event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json, application_event_version
                ) VALUES (
                  ${`evt:bulk:${i}`}, 'thread', ${threadId}, ${i}, 'message.updated',
                  ${nowIso}, 'provider',
                  ${JSON.stringify({ id: `msg:old:${i}`, streaming: false, text: "hist" })},
                  '{}', 2
                )
              `;
            }
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                'evt:idx-stream:broken', 'thread', ${threadId}, 5000, 'message.updated',
                ${nowIso}, 'provider', '{broken', '{}', 2
              )
            `;
          }),
        );

        // Append 10 streaming snapshots for messageId
        const streamingEvents: Array<OrchestrationV2DomainEvent> = Array.from(
          { length: 10 },
          (_, index) =>
            testEvents.messageUpdated({
              id: `evt:idx-stream:${index}`,
              occurredAt: now,
              payload: messageFixture({
                createdBy: "agent",
                creationSource: "provider",
                id: messageId,
                threadId,
                role: "assistant",
                text: `partial-${index}`,
                streaming: true,
                createdAt: now,
              }),
            }),
        );
        yield* store.appendAgentEvents({ events: streamingEvents });

        const lookups: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
        yield* store
          .appendAgentEvents({
            events: [
              testEvents.messageUpdated({
                id: "evt:idx-stream:final",
                occurredAt: now,
                payload: messageFixture({
                  createdBy: "agent",
                  creationSource: "provider",
                  id: messageId,
                  threadId,
                  role: "assistant",
                  text: "Finalized after 5000 rows",
                  createdAt: now,
                }),
              }),
            ],
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const compiled = statement.compile();
              if (compiled[0].includes("INDEXED BY orchestration_events_snapshot_revisions_idx")) {
                lookups.push(compiled);
              }
              return Effect.succeed(statement);
            }),
          );
        assert.lengthOf(lookups, 1);
        const [query, params] = lookups[0]!;
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${query}`,
          params,
        );
        assert.match(
          plan.map((row) => row.detail).join("\n"),
          /SEARCH orchestration_events USING (?:COVERING )?INDEX orchestration_events_snapshot_revisions_idx \(stream_id=\? AND event_type=\? AND <expr>=\? AND sequence<\?\)/,
        );

        const counts = yield* sql<{ readonly total: number; readonly streaming: number }>`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.streaming') END) AS streaming
          FROM orchestration_events
          WHERE stream_id = ${threadId}
        `;
        assert.equal(counts[0]?.total, 5_002);
        assert.equal(counts[0]?.streaming, 0);
      }),
  );

  it.effect("orders project and V2 agent events in the retained application event source", () =>
    Effect.gen(function* () {
      const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projectId = ProjectId.make("project-shared-stream");
      const threadId = ThreadId.make("thread-shared-stream");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const occurredAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const now = DateTime.formatIso(occurredAt);
      const baselineSequence = yield* eventStore.latestApplicationSequence;

      const projectEvent = yield* eventStore.appendProjectEvent({
        type: "project.created",
        eventId: EventId.make("event-project-shared-stream"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: now,
        commandId: CommandId.make("command-project-shared-stream"),
        causationEventId: null,
        correlationId: CommandId.make("command-project-shared-stream"),
        metadata: {},
        payload: {
          projectId,
          title: "Shared stream",
          workspaceRoot: "/tmp/shared-stream",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });
      const [threadEvent] = yield* eventStore.appendAgentEvents({
        commandId: CommandId.make("command-thread-shared-stream"),
        events: [
          testEvents.threadCreated({
            id: "event-thread-shared-stream",
            providerInstanceId,
            occurredAt,
            payload: threadFixture({
              id: threadId,
              projectId,
              title: "Thread",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
              lineage: {
                rootThreadId: threadId,
                parentThreadId: null,
                relationshipToParent: null,
              },
              createdAt: occurredAt,
            }),
          }),
        ],
      });

      const applicationEvents = yield* eventStore
        .streamApplicationEvents({ afterSequence: baselineSequence })
        .pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.map((chunk) => Array.from(chunk)),
        );
      assert.deepEqual(
        applicationEvents.map((event) => event.sequence),
        [projectEvent.sequence, threadEvent!.sequence],
      );
      assert.isTrue("aggregateKind" in applicationEvents[0]!);
      assert.isTrue("event" in applicationEvents[1]!);

      const finiteReplay = yield* eventStore
        .readApplicationEvents({
          afterSequence: baselineSequence,
          throughSequence: threadEvent!.sequence,
        })
        .pipe(
          Stream.runCollect,
          Effect.map((chunk) => Array.from(chunk)),
        );
      assert.deepEqual(
        finiteReplay.map((event) => event.sequence),
        [projectEvent.sequence, threadEvent!.sequence],
      );
    }),
  );
  it.effect("measures only a bounded thread replay before decoding its payloads", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("measured-replay-thread");
      const baseline = yield* store.latestApplicationSequence;
      const unicodePayload = '{"text":"🦊"}';
      const oversizedPayload = "{" + "x".repeat(1_048_576);
      let streamVersion = 0;
      const insert = Effect.fn(function* (input: {
        readonly id: string;
        readonly payload: string;
        readonly type?: string;
        readonly threadId?: string;
        readonly version?: number;
      }) {
        const rows = yield* sql<{ readonly sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${input.id}, 'thread', ${input.threadId ?? threadId},
            ${streamVersion++}, ${input.type ?? "thread.metadata-updated"},
            '2026-09-04T00:00:00.000Z', 'server', ${input.payload}, '{}', ${input.version ?? 2}
          ) RETURNING sequence
        `;
        return rows[0]!.sequence;
      });
      const first = yield* insert({
        id: "measured-replay-1",
        payload: unicodePayload,
        type: "thread.created",
      });
      yield* insert({
        id: "measured-unrelated",
        threadId: "other-replay-thread",
        payload: oversizedPayload,
      });
      yield* insert({ id: "measured-legacy", payload: oversizedPayload, version: 1 });
      const head = yield* insert({
        id: "measured-replay-02",
        type: "subagent.updated",
        payload: oversizedPayload,
      });
      const later = yield* insert({ id: "measured-replay-003", payload: "{}" });
      const range = { threadId, afterSequence: baseline, throughSequence: head, maxEvents: 128 };
      assert.deepEqual(yield* store.getAgentReplayStats(range), {
        eventCount: 2,
        rawPayloadBytes: Buffer.byteLength(unicodePayload) + Buffer.byteLength(oversizedPayload),
        hasCreateEvent: true,
      });
      assert.deepEqual(yield* store.getAgentReplayStats({ ...range, afterSequence: first }), {
        eventCount: 1,
        rawPayloadBytes: Buffer.byteLength(oversizedPayload),
        hasCreateEvent: false,
      });
      assert.equal(
        (yield* store.getAgentReplayStats({ ...range, throughSequence: later, maxEvents: 1 }))
          .eventCount,
        2,
      );
      assert.deepEqual(yield* store.getAgentReplayStats({ ...range, afterSequence: later }), {
        eventCount: 0,
        rawPayloadBytes: 0,
        hasCreateEvent: false,
      });
      assert.deepEqual(
        yield* store.getReplayStats({ afterSequence: baseline, throughSequence: head }),
        {
          eventCount: 3,
          rawPayloadBytes:
            Buffer.byteLength(unicodePayload) + 2 * Buffer.byteLength(oversizedPayload),
        },
      );
    }),
  );

  it.effect.each([
    ["agent", "thread"],
    ["application", "thread"],
    ["application", "project"],
  ] as const)(
    "%s replay skips unknown %s types but rejects malformed known payloads",
    ([reader, aggregateKind]) =>
      Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const streamId = ThreadId.make(`skip-unknown:${reader}:${aggregateKind}`);
        const now = "2026-01-05T00:00:00.000Z";
        const insertRow = Effect.fnUntraced(function* (
          version: number,
          eventType: string,
          payload: string,
        ) {
          const [row] = yield* sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${`${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version}, ${eventType},
            ${now}, 'server', ${payload}, '{}', 2
          ) RETURNING sequence
        `;
          return row!.sequence;
        });
        const read = (
          afterSequence: number,
          throughSequence: number,
          skipUnknownEventTypes = false,
          limit?: number,
        ) => {
          const input = { afterSequence, throughSequence, skipUnknownEventTypes };
          return reader === "agent"
            ? store
                .readAgentEvents({
                  ...input,
                  threadId: streamId,
                  ...(limit === undefined ? {} : { limit }),
                })
                .pipe(
                  Stream.map((event) => event.sequence),
                  Stream.runCollect,
                )
            : store.readApplicationEvents(input).pipe(
                Stream.map((event) => event.sequence),
                Stream.runCollect,
              );
        };
        const knownType =
          aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated";
        const knownPayload = JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:known", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        );
        const baseline = yield* store.latestApplicationSequence;
        const before = yield* insertRow(0, knownType, knownPayload);
        yield* Effect.forEach(
          Array.from({ length: 1_000 }, (_, i) => i + 1),
          (version) => insertRow(version, "future.event", "not JSON"),
          { discard: true },
        );
        yield* insertRow(
          1_001,
          aggregateKind === "thread" ? "project.meta-updated" : "provider-session.detached",
          "{}",
        );
        const after = yield* insertRow(1_002, knownType, knownPayload);
        const highWater = yield* insertRow(1_003, "future.trailing", "{}");
        yield* insertRow(1_004, knownType, knownPayload);
        assert.deepEqual(yield* read(baseline, highWater, true), [before, after]);
        assert.isTrue(isPersistenceDecodeError(yield* read(baseline, highWater).pipe(Effect.flip)));
        if (reader === "agent") {
          assert.deepEqual(yield* read(baseline, highWater, true, 2), [before]);
        }
        const beforeBroken = yield* store.latestApplicationSequence;
        const broken = yield* insertRow(
          1_005,
          aggregateKind === "thread" ? "thread.metadata-updated" : "project.created",
          "{}",
        );
        assert.isTrue(
          isPersistenceDecodeError(yield* read(beforeBroken, broken, true).pipe(Effect.flip)),
        );
      }),
  );
});

it.effect.each(["high-water", "replay"] as const)(
  "bounds application live events while the %s query is blocked",
  (phase) =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const now = "2026-01-03T00:00:00.000Z";
        const projectId = ProjectId.make(`project:blocked-${phase}`);
        const projectEvent = yield* store.appendProjectEvent({
          type: "project.created",
          eventId: EventId.make(`event:blocked-${phase}:created`),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: now,
          commandId: CommandId.make(`command:blocked-${phase}`),
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "Blocked stream",
            workspaceRoot: "/tmp/blocked-stream",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        });
        if (projectEvent.type !== "project.created")
          return yield* Effect.die("Expected project.created");
        const readStarted = yield* Deferred.make<void>();
        const readClosed = yield* Deferred.make<void>();
        const blockRead: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (
            query.includes("FROM orchestration_events") &&
            query.includes("MAX(sequence)") === (phase === "high-water")
          ) {
            return Deferred.succeed(readStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(readClosed, undefined)),
              Effect.as(statement),
            );
          }
          return Effect.succeed(statement);
        };
        const reader = yield* store
          .streamApplicationEvents({ afterSequence: projectEvent.sequence })
          .pipe(
            Stream.provideService(Statement.CurrentTransformer, blockRead),
            Stream.runDrain,
            Effect.result,
            Effect.forkScoped,
          );
        yield* Deferred.await(readStarted);
        yield* store.publishCommitted(
          Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
            ...projectEvent,
            eventId: EventId.make(`event:blocked-${phase}:${index}`),
            sequence: projectEvent.sequence + index + 1,
          })),
        );
        yield* Deferred.await(readClosed);
        const result = yield* Fiber.join(reader);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "PersistenceSqlError");
          assert.isTrue(isLiveStreamBufferError(result.failure.cause));
        }
      }),
    ).pipe(Effect.provide(Layer.fresh(layerTest))),
);

// The tail subscribes, reads the high water, then replays up to it. Retention can pass at any point.
it.effect.each([
  { phase: "high-water", failOnPruned: true },
  { phase: "replay", failOnPruned: true },
  { phase: "replay", failOnPruned: false },
] as const)(
  "a tail whose missed events are pruned before its $phase read (failOnPruned: $failOnPruned)",
  ({ phase, failOnPruned }) =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:pruned-tail");
      const append = Effect.fnUntraced(function* (index: number) {
        const [stored] = yield* store.appendAgentEvents({
          events: [
            testEvents.threadCreated({
              id: `event:pruned-tail:${index}`,
              occurredAt: now,
              payload: threadFixture({
                id: threadId,
                projectId: ProjectId.make("project:pruned-tail"),
                title: "Pruned tail",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
                createdAt: now,
              }),
            }),
          ],
        });
        return stored!;
      });
      const tail = (afterSequence: number) =>
        store.streamProjectedApplicationEvents({
          afterSequence,
          project: ({ sequence }) => ({ sequence }),
          failOnPruned,
        });
      const cursor = (yield* append(0)).sequence;
      let pruned = false;
      const pruneBeforeRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (
          pruned ||
          !query.includes("FROM orchestration_events") ||
          query.includes("MAX(sequence)") !== (phase === "high-water")
        )
          return Effect.succeed(statement);
        pruned = true;
        return Effect.gen(function* () {
          const missed = phase === "high-water" ? (yield* append(1)).sequence : cursor + 1;
          if (phase === "high-water") yield* append(2);
          yield* sql`
            INSERT INTO orchestration_v2_projection_metadata (
              projection_name, schema_version, last_sequence, updated_at
            ) VALUES (
              ${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${missed},
              ${DateTime.formatIso(now)}
            )
          `;
          yield* sql`DELETE FROM orchestration_events WHERE sequence = ${missed}`;
          return statement;
        }).pipe(Effect.orDie);
      };
      if (phase === "replay") {
        assert.equal((yield* append(1)).sequence, cursor + 1);
        yield* append(2);
      }
      const result = yield* tail(cursor).pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.provideService(Statement.CurrentTransformer, pruneBeforeRead),
        Effect.result,
      );
      const newest = yield* store.latestApplicationSequence;
      if (failOnPruned) {
        assert.equal(result._tag, "Failure");
        if (result._tag !== "Failure") return;
        assert.deepInclude(result.failure, {
          _tag: "PrunedBoundaryCrossed",
          afterSequence: cursor,
          prunedThroughSequence: cursor + 1,
        });
      } else {
        assert.equal(result._tag, "Success");
        if (result._tag !== "Success") return;
        assert.deepEqual(Array.from(result.success), [{ sequence: newest }]);
      }

      // A cursor at the newest event missed nothing, even below the boundary.
      yield* sql`UPDATE orchestration_v2_projection_metadata SET last_sequence = ${newest + 10}
        WHERE projection_name = ${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}`;
      const pull = yield* Stream.toPull(tail(newest));
      const live = yield* pull.pipe(Effect.forkScoped({ startImmediately: true }));
      const next = yield* append(3);
      yield* store.publishCommitted([next]);
      assert.deepEqual(yield* Fiber.join(live), [{ sequence: next.sequence }]);
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);
