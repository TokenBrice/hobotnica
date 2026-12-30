import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Queue from "effect/Queue";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import { LIVE_STREAM_MAX_ITEMS } from "../lib/LiveStreamBudget.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import {
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  isLiveStreamBufferError,
  encodeJson,
  layerTest,
  providerInstanceId,
  providerDriver,
  modelSelection,
  makeThread,
  threadCreatedEvent,
} from "./FoundationPersistence.testkit.ts";

it.effect(
  "commits an ordered provider batch atomically and publishes only after the outer commit",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const store = yield* EventStore.EventStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:single-stream-batch"), now);
      yield* sink.write({ events: [threadCreatedEvent({ id: "batch-created", thread, now })] });
      const message = (id: string): OrchestrationV2DomainEvent =>
        testEvents.messageUpdated({
          id: id,
          occurredAt: now,
          payload: messageFixture({
            id: MessageId.make("batch-message"),
            threadId: thread.id,
            createdBy: "agent",
            creationSource: "provider",
            role: "assistant",
            text: id,
            streaming: true,
            createdAt: now,
          }),
        });
      const highWater = yield* sink.latestSequence();
      const callerError = { _tag: "CallerError" } as const;
      assert.strictEqual(
        yield* sink.withProviderBatch(Effect.fail(callerError)).pipe(Effect.flip),
        callerError,
      );
      const failed = yield* sink
        .withProviderBatch(
          Effect.gen(function* () {
            yield* sink.write({ events: [message("batch-duplicate")] });
            yield* sink.write({ events: [message("batch-duplicate")] });
          }),
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      assert.equal(yield* sink.latestSequence(), highWater);
      assert.isEmpty((yield* projections.getThreadRecords(thread.id, ["messages"])).messages);

      const firstPublished = yield* Deferred.make<void>();
      const writesApplied = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const live = yield* sink.stream({ afterSequence: highWater }).pipe(
        Stream.tap(() => Deferred.succeed(firstPublished, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const batch = yield* sink
        .withProviderBatch(
          Effect.gen(function* () {
            yield* sink.write({ events: [message("batch-first")] });
            yield* sink.write({ events: [message("batch-second")] });
            assert.equal(
              (yield* projections.getThreadRecords(thread.id, ["messages"])).messages[0]?.text,
              "batch-second",
            );
            yield* Deferred.succeed(writesApplied, undefined);
            yield* Deferred.await(release);
          }),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(writesApplied);
      yield* TestClock.adjust(0);
      assert.isFalse(yield* Deferred.isDone(firstPublished));
      assert.isUndefined(yield* Effect.sync(() => batch.pollUnsafe()));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(batch);
      const published = yield* Fiber.join(live);
      assert.deepEqual(
        published.map((stored) => stored.event.id),
        ["batch-first", "batch-second"],
      );
      assert.deepEqual(
        yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect),
        published,
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

function nodeComparisonEvent(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  const nodeId = NodeId.make(`node:${thread.id}`);
  return {
    id: EventId.make(`node-cache:${thread.id}`),
    type: "node.updated",
    threadId: thread.id,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId: thread.id,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "assistant_message",
      status: "running",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
}

it.effect("commits other threads' writes ahead of a thread's queued provider snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const [busy, independent] = ["busy", "independent"].map((id) =>
      makeThread(ThreadId.make(id), now),
    );
    yield* sink.write({
      events: [busy!, independent!].map((thread) =>
        threadCreatedEvent({ id: `created:${thread.id}`, thread, now }),
      ),
    });
    const highWater = yield* sink.latestSequence();
    const busyNode = nodeComparisonEvent(busy!, now);
    const snapshot = {
      type: "node.updated" as const,
      driver: providerDriver,
      node: busyNode.payload,
    };
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const pulled = yield* Deferred.make<void>();
    let writes = 0;
    let pulls = 0;
    const input = yield* Queue.unbounded<typeof snapshot>();
    const provider = yield* sink
      .consumeProviderEvents(
        Stream.fromQueue(input).pipe(
          Stream.take(3),
          Stream.tap(() => (++pulls === 3 ? Deferred.succeed(pulled, undefined) : Effect.void)),
        ),
        () =>
          Effect.gen(function* () {
            const id = EventId.make(`busy-provider-${++writes}`);
            yield* sink.write({ events: [{ ...busyNode, id }] });
            if (writes > 1) return;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }),
        Effect.succeed(false),
        Effect.succeed(true),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Queue.offer(input, snapshot);
    yield* Deferred.await(started);
    yield* Queue.offerAll(
      input,
      [2, 3].map((n) => ({
        ...snapshot,
        node: { ...busyNode.payload, id: NodeId.make(`node:busy:${n}`) },
      })),
    );
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    const writeTo = (event: OrchestrationV2DomainEvent, id: string) =>
      sink
        .write({ events: [{ ...event, id: EventId.make(id) }] })
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const sameThread = yield* writeTo(busyNode, "busy-command");
    const otherThread = yield* writeTo(nodeComparisonEvent(independent!, now), "independent");
    const childOfBusy = yield* writeTo(
      {
        id: EventId.make("unused"),
        type: "provider-thread.updated",
        threadId: independent!.id,
        driver: providerDriver,
        providerInstanceId,
        occurredAt: now,
        payload: providerThreadFixture({
          id: ProviderThreadId.make("provider-thread:busy-child"),
          driver: providerDriver,
          providerInstanceId,
          appThreadId: busy!.id,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          createdAt: now,
        }),
      },
      "busy-child",
    );
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(provider);
    yield* Fiber.join(sameThread);
    yield* Fiber.join(otherThread);
    yield* Fiber.join(childOfBusy);
    const store = yield* EventStore.EventStoreV2;
    const events = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
    assert.deepEqual(
      events.map((stored) => stored.event.id),
      [
        "busy-provider-1",
        "independent",
        "busy-provider-2",
        "busy-provider-3",
        "busy-command",
        "busy-child",
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);

it.effect(
  "reuses node comparisons and writes thread bookkeeping once per provider transaction",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("node-comparison-cache"), now);
      yield* sink.write({
        events: [threadCreatedEvent({ id: "node-cache-created", thread, now })],
      });
      const event = nodeComparisonEvent(thread, now);
      const statements = { nodeReads: 0, threadTouches: 0, highWaterWrites: 0 };
      const observe: Statement.Transformer = (statement) => {
        const text = statement.compile()[0];
        if (
          text.includes("SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id")
        )
          statements.nodeReads++;
        if (text.includes("UPDATE orchestration_v2_projection_threads")) statements.threadTouches++;
        if (text.includes("INSERT INTO orchestration_v2_projection_metadata"))
          statements.highWaterWrites++;
        return Effect.succeed(statement);
      };
      const lastOccurredAt = DateTime.add(now, { minutes: 3 });
      yield* sink
        .withProviderBatch(
          Effect.gen(function* () {
            for (let n = 0; n < 21; n++)
              assert.isFalse(yield* projections.isNodeStored(event.payload));
            assert.equal(statements.nodeReads, 1);
            yield* sink.write({ events: [event] });
            assert.isTrue(yield* projections.isNodeStored(event.payload));
            for (const minutes of [1, 2, 3]) {
              yield* sink.write({
                events: [
                  {
                    ...event,
                    id: EventId.make(`node-cache-touch:${minutes}`),
                    occurredAt: DateTime.add(now, { minutes }),
                  },
                ],
              });
            }
            assert.deepEqual([statements.threadTouches, statements.highWaterWrites], [0, 0]);
          }),
        )
        .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
      assert.deepEqual([statements.threadTouches, statements.highWaterWrites], [1, 1]);
      assert.deepEqual(
        DateTime.toEpochMillis((yield* projections.getThread(thread.id)).updatedAt),
        DateTime.toEpochMillis(lastOccurredAt),
      );
      assert.deepEqual(
        yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = 'thread-projections'`,
        [{ last_sequence: yield* sink.latestSequence() }],
      );
      const completed = { ...event.payload, status: "completed" as const, completedAt: now };
      yield* sink.write({
        events: [{ ...event, id: EventId.make("node-cache-completed"), payload: completed }],
      });
      yield* sink.withProviderBatch(
        Effect.gen(function* () {
          assert.isFalse(yield* projections.isNodeStored(event.payload));
          assert.isTrue(yield* projections.isNodeStored(completed));
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);

it.effect.each(
  (["none", "duplicate", "after-write"] as const).flatMap((failure) =>
    [1, 10].map((streams) => ({ failure, streams })),
  ),
)(
  "shares the writer and isolates failure=$failure across $streams independent consumers",
  ({ failure, streams }) => {
    const rollback = failure !== "none";
    const failedIndex = failure === "after-write" ? 0 : streams - 1;
    const jobError = { _tag: "InvalidUpdate" } as const;
    const writes: number[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (span.name === "orchestrationV2.EventSink.providerBatch" && Exit.isSuccess(exit)) {
            writes.push(Number(span.attributes.get("orchestration_v2.batch_writes")));
          }
        };
        return span;
      },
    });
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threads = Array.from({ length: streams }, (_, index) =>
        makeThread(ThreadId.make(`shared:${index}`), now),
      );
      yield* sink.write({
        events: threads.map((thread, index) =>
          threadCreatedEvent({ id: `created:${index}`, thread, now }),
        ),
      });
      const node = nodeComparisonEvent(threads[0]!, now);
      yield* sink.write({ events: [node] });
      const highWater = yield* sink.latestSequence();
      const store = yield* EventStore.EventStoreV2;
      const publications = yield* Queue.unbounded<EventId>();
      yield* sink.stream({ afterSequence: highWater }).pipe(
        Stream.runForEach((stored) => Queue.offer(publications, stored.event.id)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const pulled = yield* Deferred.make<void>();
      let arrivals = 0;
      const inputs = yield* Effect.forEach(threads, () =>
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>(),
      );
      const consumers = yield* Effect.forEach(inputs, (input, index) =>
        sink
          .consumeProviderEvents(
            Stream.fromQueue(input).pipe(
              Stream.tap(() =>
                ++arrivals === streams ? Deferred.succeed(pulled, undefined) : Effect.void,
              ),
            ),
            (raw) =>
              raw.type === "message.updated"
                ? Effect.gen(function* () {
                    if (failure === "after-write" && index !== failedIndex) {
                      assert.isTrue(yield* projections.isNodeStored(node.payload));
                    }
                    yield* sink.write({
                      events: [
                        testEvents.messageUpdated({
                          id:
                            failure === "duplicate" && index === failedIndex
                              ? "created:0"
                              : `shared-event:${index}`,
                          threadId: raw.message.threadId,
                          occurredAt: DateTime.add(now, { minutes: index + 1 }),
                          payload: raw.message,
                        }),
                        ...(failure === "after-write" && index === failedIndex
                          ? [
                              {
                                ...node,
                                id: EventId.make("rolled-back-node"),
                                occurredAt: DateTime.add(now, { hours: 1 }),
                                payload: {
                                  ...node.payload,
                                  status: "completed" as const,
                                  completedAt: now,
                                },
                              },
                            ]
                          : []),
                      ],
                    });
                    if (failure === "after-write" && index === failedIndex)
                      return yield* Effect.fail(jobError);
                  })
                : Effect.void,
            Effect.succeed(false),
            Effect.succeed(true),
          )
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
      );
      for (let index = 0; index < threads.length; index++) {
        yield* Queue.offer(inputs[index]!, {
          type: "message.updated",
          driver: ProviderDriverKind.make("codex"),
          message: messageFixture({
            id: MessageId.make(`message:${index}`),
            threadId: threads[index]!.id,
            createdBy: "agent",
            creationSource: "provider",
            role: "assistant",
            text: `stream:${index}`,
            streaming: true,
            createdAt: now,
          }),
        });
      }
      yield* Deferred.await(pulled);
      yield* Effect.forEach(inputs, Queue.end, { discard: true });
      const exits = yield* Effect.forEach(consumers, Fiber.join);
      if (rollback) {
        const exit = exits[failedIndex]!;
        assert.isTrue(Exit.isFailure(exit));
        if (failure === "after-write" && Exit.isFailure(exit))
          assert.strictEqual(Cause.squash(exit.cause), jobError);
      }
      yield* TestClock.adjust(0);
      const replay = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
      assert.deepEqual(
        replay.length === 0 ? [] : yield* Queue.takeN(publications, replay.length),
        replay.map((stored) => stored.event.id),
      );
      assert.equal(yield* Queue.size(publications), 0);
      assert.deepEqual(writes, rollback && streams === 1 ? [] : [streams - (rollback ? 1 : 0)]);
      assert.equal(yield* sink.latestSequence(), highWater + streams - (rollback ? 1 : 0));
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(
        yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = 'thread-projections'`,
        [{ last_sequence: yield* sink.latestSequence() }],
      );
      for (let index = 0; index < threads.length; index++) {
        const failed = rollback && index === failedIndex;
        assert.lengthOf(
          (yield* projections.getThreadRecords(threads[index]!.id, ["messages"])).messages,
          failed ? 0 : 1,
        );
        assert.equal(
          DateTime.toEpochMillis((yield* projections.getThread(threads[index]!.id)).updatedAt),
          DateTime.toEpochMillis(failed ? now : DateTime.add(now, { minutes: index + 1 })),
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.fresh(layerTest)),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ T3CODE_PROVIDER_COMMIT_BATCHING: true }),
      ),
    );
  },
);

it.effect.each([false, true])("groups shutdown commits with rollback=%s", (fail) => {
  let commits = 0;
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (time, exit) => {
        end(time, exit);
        if (span.name === "COMMIT") commits++;
      };
      return span;
    },
  });
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const events = yield* EventStore.EventStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const threads = Array.from({ length: 65 }, (_, i) =>
      ThreadId.make(`shutdown-group:${String(i).padStart(2, "0")}`),
    );
    const sharedSession = {
      id: ProviderSessionId.make("shutdown-shared"),
      driver: providerDriver,
      providerInstanceId,
      status: "ready" as const,
      cwd: process.cwd(),
      model: modelSelection.model,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    yield* sink.write({
      events: threads.flatMap((threadId, i): OrchestrationV2DomainEvent[] => [
        threadCreatedEvent({ id: `shutdown-create:${i}`, thread: makeThread(threadId, now), now }),
        ...(i < 2
          ? [
              {
                id: EventId.make(`shutdown-session:${i}`),
                type: "provider-session.attached" as const,
                threadId,
                occurredAt: now,
                payload: sharedSession,
              },
            ]
          : []),
        testEvents.providerThreadUpdated({
          id: `shutdown-provider:${i}`,
          threadId,
          occurredAt: now,
          payload: providerThreadFixture({
            id: ProviderThreadId.make(`shutdown-provider:${i}`),
            driver: providerDriver,
            providerInstanceId,
            providerSessionId: i < 2 ? sharedSession.id : null,
            appThreadId: threadId,
            status: i === 1 || i === 32 ? "idle" : "active",
            createdAt: now,
          }),
        }),
      ]),
    });
    yield* outbox.enqueue(
      threads.map((threadId, i) => ({
        id: `shutdown-effect:${i}`,
        commandId: CommandId.make(`shutdown-command:${i}`),
        threadId,
        request: { type: "provider-turn.start" as const, runId: RunId.make(`shutdown-run:${i}`) },
      })),
    );
    let eventlessNotifications = 0;
    let armed = fail;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(ServerSettings.layerTest()),
      Effect.provideService(EffectOutbox.EffectOutboxV2, {
        ...outbox,
        signalCancellations: (ids) =>
          Effect.gen(function* () {
            assert.isTrue(Option.isNone(yield* Effect.serviceOption(sql.transactionService)));
            eventlessNotifications += ids.length;
            yield* outbox.signalCancellations(ids);
          }),
      }),
      Effect.provideService(
        EffectWorker.OrchestrationEffectWorkerV2,
        EffectWorker.OrchestrationEffectWorkerV2.of({
          awaitWork: Effect.void,
          runOnce: () => Effect.succeed(false),
          nextClaimableAt: () => Effect.succeedNone,
          drain: () => Effect.succeed(0),
        }),
      ),
      Effect.provideService(EventSink.EventSinkV2, {
        ...sink,
        commitCommand: (input) =>
          armed && input.threadId === threads[33]
            ? Effect.die("injected shutdown failure")
            : sink.commitCommand(input),
      }),
    );
    commits = 0;
    const result = yield* recovery.reconcile("shutdown").pipe(Effect.exit);
    assert.equal(Exit.isFailure(result), fail);
    // 3 thread-reconciliation batches + 1 atomic outbox process-loss transaction.
    assert.equal(commits, fail ? 1 : 4);
    const receipts =
      yield* sql`SELECT aggregate_id FROM orchestration_command_receipts WHERE command_type = 'provider-runtime.reconcile' ORDER BY aggregate_id`;
    assert.deepEqual(
      receipts.map((r) => r.aggregate_id),
      threads.slice(0, fail ? 32 : 65).filter((_, i) => i !== 1 && i !== 32),
    );
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("runtime"),
      fail ? threads.slice(32) : [],
    );
    assert.equal(eventlessNotifications, fail ? 1 : 2);
    for (const [i] of threads.entries()) {
      const effect = Option.getOrThrow(yield* outbox.get(`shutdown-effect:${i}`));
      assert.equal(effect.status, !fail || i < 32 ? "cancelled" : "pending");
    }
    assert.equal(
      (yield* events.read({ afterSequence: 0 }).pipe(Stream.runCollect)).filter(
        (e) =>
          e.event.type === "provider-session.updated" && e.event.payload.id === sharedSession.id,
      ).length,
      1,
    );
    armed = false;
    yield* recovery.reconcile("shutdown");
    assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    const highWater = yield* sink.latestSequence();
    yield* recovery.reconcile("shutdown");
    assert.equal(yield* sink.latestSequence(), highWater);
  }).pipe(
    Effect.provide(Layer.fresh(layerTest)),
    Effect.withTracer(tracer),
    Effect.withTracerEnabled(true),
    Effect.provideService(Statement.SpanPropagationEnabled, true),
  );
});

const describeIsolated = it.layer(layerTest, { buildPerTest: true });

describeIsolated("orchestration V2 foundation persistence: streams and replay", (it) => {
  it.effect("projects oversized tool bodies once before replay and live RPC retention", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:large-stream-body"), now);
      const output = {
        content: [{ type: "text", text: "first line\n" + "x".repeat(9 * 1024 * 1024) }],
      };
      const tool: OrchestrationV2TurnItem = turnItemFixture({
        id: TurnItemId.make("tool:large-stream-body"),
        type: "dynamic_tool",
        threadId: thread.id,
        runId: null,
        nodeId: null,
        ordinal: 1,
        status: "running",
        title: "Large tool",
        toolName: "mcp__large_tool",
        input: { query: "details" },
        output,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      });
      const [created] = yield* sink.write({
        events: [
          threadCreatedEvent({ id: "event:large-stream-body:created", thread, now }),
          testEvents.turnItemUpdated({
            id: "event:large-stream-body:replay",
            threadId: thread.id,
            occurredAt: now,
            payload: tool,
          }),
        ],
      });
      const subscribe = () =>
        Stream.toPull(
          sink.stream({
            threadId: thread.id,
            afterSequence: created!.sequence,
            bounded: true,
          }),
        );
      const pull = yield* subscribe();
      const other = yield* subscribe();
      const replay = yield* pull;
      assert.lengthOf(replay, 1);
      assert.lengthOf(yield* other, 1);
      assert.equal(replay[0]!.event.type, "turn-item.updated");
      assert.isBelow(Buffer.byteLength(yield* encodeJson(replay)), 4_000);
      const stringify = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(JSON, "stringify")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const [completed] = yield* sink.write({
        events: [
          testEvents.turnItemUpdated({
            id: "event:large-stream-body:live",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...tool, status: "completed", completedAt: now },
          }),
        ],
      });
      const live = yield* pull;
      const otherLive = yield* other;
      assert.deepEqual(
        live.map((stored) => stored.sequence),
        [completed!.sequence],
      );
      // Both subscribers get one shared projection, so the live budget sizes it once.
      assert.strictEqual(otherLive[0], live[0]);
      assert.lengthOf(
        stringify.mock.calls.filter(([value]) => value === live[0] || value === otherLive[0]),
        1,
      );
      assert.isBelow(Buffer.byteLength(yield* encodeJson(live)), 4_000);
      for (const stored of [...replay, ...live]) {
        assert.equal(stored.event.type, "turn-item.updated");
        if (stored.event.type !== "turn-item.updated") return;
        assert.equal(stored.event.payload.type, "dynamic_tool");
        if (stored.event.payload.type !== "dynamic_tool") return;
        assert.notProperty(stored.event.payload, "output");
      }
      const persisted = yield* store.read({ threadId: thread.id }).pipe(Stream.runCollect);
      const fullEvent = persisted.find((stored) => stored.sequence === completed!.sequence)!.event;
      assert.equal(fullEvent.type, "turn-item.updated");
      if (fullEvent.type !== "turn-item.updated") return;
      assert.equal(fullEvent.payload.type, "dynamic_tool");
      if (fullEvent.payload.type !== "dynamic_tool") return;
      assert.deepEqual(fullEvent.payload.output, output);
      const detail = (yield* projections.getThreadProjection(thread.id)).turnItems.find(
        (item) => item.id === tool.id,
      )!;
      assert.equal(detail.type, "dynamic_tool");
      if (detail.type === "dynamic_tool") assert.deepEqual(detail.output, output);
    }),
  );

  it.effect.each(["high-water", "replay"] as const)(
    "bounds live events while the V2 %s query is blocked",
    (phase) =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make(`thread:blocked-${phase}`), now);
        const [created] = yield* sink.write({
          events: [threadCreatedEvent({ id: `event:blocked-${phase}:created`, thread, now })],
        });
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
        const reader = yield* sink
          .stream({ threadId: thread.id, afterSequence: created!.sequence, bounded: true })
          .pipe(
            Stream.provideService(Statement.CurrentTransformer, blockRead),
            Stream.runDrain,
            Effect.result,
            Effect.forkScoped,
          );
        yield* Deferred.await(readStarted);
        yield* sink.write({
          events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
            id: EventId.make(`event:blocked-${phase}:${index}`),
            type: "thread.metadata-updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, title: `Updated ${index}` },
          })),
        });
        yield* Deferred.await(readClosed);
        const result = yield* Fiber.join(reader);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "EventSinkStreamError");
          assert.isTrue(isLiveStreamBufferError(result.failure.cause));
        }
      }),
  );

  it.effect(
    "keeps internal streams subscribed while replay is blocked beyond the RPC buffer cap",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:internal-stream-burst"), now);
        const [created] = yield* sink.write({
          events: [threadCreatedEvent({ id: "event:internal-stream-burst:created", thread, now })],
        });
        const readStarted = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        const blockHighWater: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          return query.includes("MAX(sequence)") && query.includes("FROM orchestration_events")
            ? Deferred.succeed(readStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRead)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };
        const eventCount = LIVE_STREAM_MAX_ITEMS + 1;
        const reader = yield* sink
          .stream({ threadId: thread.id, afterSequence: created!.sequence })
          .pipe(
            Stream.provideService(Statement.CurrentTransformer, blockHighWater),
            Stream.take(eventCount),
            Stream.runCollect,
            Effect.forkScoped,
          );
        yield* Deferred.await(readStarted);
        const written = yield* sink.write({
          events: Array.from({ length: eventCount }, (_, index) => ({
            id: EventId.make(`event:internal-stream-burst:${index}`),
            type: "thread.metadata-updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, title: `Updated ${index}` },
          })),
        });
        yield* Deferred.succeed(releaseRead, undefined);
        assert.deepEqual(
          (yield* Fiber.join(reader)).map((event) => event.sequence),
          written.map((event) => event.sequence),
        );
      }),
  );

  it.effect("filters worker replay and live queues without losing matching events", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:filtered-worker"), now);
      const other = makeThread(ThreadId.make("thread:filtered-worker-other"), now);
      const run: OrchestrationV2Run = runFixture({
        id: RunId.make("run:filtered-worker"),
        threadId: thread.id,
        providerInstanceId,
        modelSelection,
        userMessageId: MessageId.make("message:filtered-worker"),
        status: "completed",
        queuePosition: null,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
      });
      const runEvent = (id: string, payload: OrchestrationV2Run): OrchestrationV2DomainEvent =>
        testEvents.runUpdated({
          id: id,
          threadId: payload.threadId,
          runId: payload.id,
          occurredAt: now,
          payload,
        });
      const history = yield* sink.write({
        events: [
          threadCreatedEvent({ id: "event:filtered-worker:created", thread, now }),
          threadCreatedEvent({ id: "event:filtered-worker:other", thread: other, now }),
          runEvent("event:filtered-worker:history", run),
          runEvent("event:filtered-worker:other-history", {
            ...run,
            id: RunId.make("run:filtered-worker-other"),
            threadId: other.id,
          }),
        ],
      });
      const original = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_events
          WHERE sequence = ${history[0]!.sequence}
        `;
      yield* Effect.acquireRelease(
        sql`
            UPDATE orchestration_events SET payload_json = 'unreadable unrelated payload'
            WHERE sequence = ${history[0]!.sequence}
          `,
        () =>
          sql`
              UPDATE orchestration_events SET payload_json = ${original[0]!.payload_json}
              WHERE sequence = ${history[0]!.sequence}
            `.pipe(Effect.orDie),
      );
      const pull = yield* Stream.toPull(
        sink.stream({ threadId: thread.id, eventType: "run.updated" }),
      );
      assert.deepEqual(
        (yield* pull).map((stored) => stored.sequence),
        [history[2]!.sequence],
      );
      yield* sink.write({
        events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
          id: EventId.make(`event:filtered-worker:output:${index}`),
          type: "thread.metadata-updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, title: `Output ${index}` },
        })),
      });
      const live = yield* sink.write({
        events: [
          runEvent("event:filtered-worker:live:1", { ...run, status: "interrupted" }),
          runEvent("event:filtered-worker:live:2", { ...run, status: "failed" }),
        ],
      });
      assert.deepEqual(
        (yield* pull).map((stored) => stored.sequence),
        live.map((stored) => stored.sequence),
      );
    }),
  );

  it.effect("paginates catch-up beyond the event-store read limit", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-large-catch-up");
      const thread = makeThread(threadId, now);
      const eventCount = 1_005;
      const events: Array<OrchestrationV2DomainEvent> = [
        threadCreatedEvent({ id: "event:foundation-catch-up:0", thread, now }),
        ...Array.from({ length: eventCount - 1 }, (_, index) => ({
          id: EventId.make(`event:foundation-catch-up:${index + 1}`),
          type: "thread.metadata-updated" as const,
          threadId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...thread,
            title: `Catch-up update ${index + 1}`,
          },
        })),
      ];

      yield* eventSink.write({ events });
      const replayed = yield* eventSink.stream({ afterSequence: 0 }).pipe(
        Stream.take(eventCount),
        Stream.runCollect,
        Effect.map((events) => Array.from(events)),
      );

      assert.lengthOf(replayed, eventCount);
      assert.deepEqual(
        replayed.map((stored) => stored.sequence),
        Array.from({ length: eventCount }, (_, index) => index + 1),
      );
    }),
  );

  it.effect("does not lose or duplicate events while transitioning from catch-up to live", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-stream-race");
      const thread = makeThread(threadId, now);
      const created = yield* eventSink.write({
        events: [threadCreatedEvent({ id: "event:foundation-stream-race:0", thread, now })],
      });

      let afterSequence = created[0]!.sequence;
      // oxlint-disable-next-line hobotnica/no-polling-loop-in-tests -- Fixed-count writes exercise the catch-up/live handoff; each iteration awaits its event rather than polling.
      for (let index = 1; index <= 32; index += 1) {
        const nextEvent = {
          id: EventId.make(`event:foundation-stream-race:${index}`),
          type: "thread.metadata-updated" as const,
          threadId,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, title: `Race update ${index}` },
        } satisfies OrchestrationV2DomainEvent;
        const reader = yield* eventSink
          .stream({ threadId, afterSequence })
          .pipe(Stream.runHead, Effect.forkChild);
        yield* Effect.yieldNow;
        const written = yield* eventSink.write({ events: [nextEvent] });
        const received = yield* Fiber.join(reader);
        if (Option.isNone(received)) {
          return yield* Effect.die("The event stream ended before delivering the live event.");
        }
        assert.equal(received.value.sequence, written[0]?.sequence);
        assert.equal(received.value.event.id, nextEvent.id);
        afterSequence = received.value.sequence;
      }
    }),
  );

  it.effect("replays shared provider-session payloads across every bound thread", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread:foundation-shared-session:first");
      const secondThreadId = ThreadId.make("thread:foundation-shared-session:second");
      const providerSessionId = ProviderSessionId.make("provider-session:foundation:shared");
      const firstSession = {
        id: providerSessionId,
        driver: providerDriver,
        providerInstanceId,
        status: "ready" as const,
        cwd: "/workspace/first",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const secondSession = { ...firstSession, cwd: "/workspace/second" };

      yield* eventSink.write({
        events: [
          threadCreatedEvent({
            id: "event:foundation-shared-session:first-thread",
            thread: makeThread(firstThreadId, now),
            now,
          }),
          {
            id: EventId.make("event:foundation-shared-session:first-attachment"),
            type: "provider-session.attached",
            threadId: firstThreadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: firstSession,
          },
          threadCreatedEvent({
            id: "event:foundation-shared-session:second-thread",
            thread: makeThread(secondThreadId, now),
            now,
          }),
          {
            id: EventId.make("event:foundation-shared-session:second-attachment"),
            type: "provider-session.attached",
            threadId: secondThreadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: secondSession,
          },
        ],
      });

      assert.equal(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions[0]?.cwd,
        secondSession.cwd,
      );
      assert.isTrue((yield* maintenance.verify).valid);
      assert.isTrue((yield* maintenance.rebuild).valid);
    }),
  );

  it.effect("prunes covered history, imported v1 events, and legacy receipts", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-compact");
      const thread = makeThread(threadId, now);
      const messageId = MessageId.make("message:foundation-compact");
      const threadStateEvent = (
        suffix: string,
        type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:foundation-compact:${suffix}`),
        type,
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: { ...thread, lastVisitedAt: now },
      });
      const messageEvent = (suffix: string, text: string): OrchestrationV2DomainEvent =>
        testEvents.messageUpdated({
          id: `event:foundation-compact:${suffix}`,
          occurredAt: now,
          payload: messageFixture({ id: messageId, threadId, text, createdAt: now }),
        });
      const nodeId = NodeId.make("node:foundation-compact");
      const nodeEvent = (
        suffix: string,
        status: "running" | "completed",
      ): OrchestrationV2DomainEvent =>
        testEvents.nodeUpdated({
          id: `event:foundation-compact:${suffix}`,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "assistant_message",
            status,
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: status === "completed" ? now : null,
          },
        });
      const itemEvent = (suffix: string, text: string): OrchestrationV2DomainEvent =>
        testEvents.turnItemUpdated({
          id: `event:foundation-compact:${suffix}`,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make("turn-item:foundation-compact"),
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
            text,
            streaming: false,
          }),
        });

      yield* eventSink.write({
        events: [
          threadCreatedEvent({ id: "event:foundation-compact:create", thread, now }),
          threadStateEvent("meta", "thread.metadata-updated"),
          threadStateEvent("visit-1", "thread.visited"),
          messageEvent("message-1", "streaming"),
          nodeEvent("node-1", "running"),
          itemEvent("item-1", "streaming"),
          itemEvent("item-middle", "still streaming"),
          ...Array.from({ length: 501 }, (_, index) =>
            threadStateEvent(`history-${index}`, "thread.visited"),
          ),
          threadStateEvent("tags-1", "thread.tags-updated"),
          threadStateEvent("visit-2", "thread.visited"),
          messageEvent("message-2", "final"),
          nodeEvent("node-2", "completed"),
          itemEvent("item-2", "final"),
          // Older clients skip tag events, so these must not remove the rename above.
          threadStateEvent("tags-2", "thread.tags-updated"),
        ],
      });
      const beforeCompaction = yield* projections.getThreadProjection(threadId);

      // The first pass only marks the head; the second pass prunes after 1 day.
      const marked = yield* maintenance.pruneEventStore();
      assert.equal(marked.deletedEventCount, 0);
      yield* TestClock.adjust("1 day");
      const summary = yield* maintenance.pruneEventStore();
      assert.isAtLeast(summary.deletedEventCount, 504);
      assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 0);

      const remaining = yield* sql<{ readonly event_id: string }>`
        SELECT event_id
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        remaining.map((row) => row.event_id),
        ["event:foundation-compact:create", "event:foundation-compact:tags-2"],
      );

      assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeCompaction);
    }),
  );

  it.effect("verifies and rebuilds projections with cross-thread subagent relations", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:foundation-cross-thread:parent");
      const childThreadId = ThreadId.make("thread:foundation-cross-thread:child");
      const childProviderThreadId = ProviderThreadId.make(
        "provider-thread:foundation-cross-thread:child",
      );
      const subagentId = NodeId.make("subagent:foundation-cross-thread");
      const spawnTransferId = ContextTransferId.make("transfer:foundation-cross-thread:spawn");
      const resultTransferId = ContextTransferId.make("transfer:foundation-cross-thread:result");
      const parentThread = makeThread(parentThreadId, now);
      const childThread = {
        ...makeThread(childThreadId, now),
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        lineage: {
          parentThreadId,
          relationshipToParent: "subagent" as const,
          rootThreadId: parentThreadId,
        },
      };

      yield* eventSink.write({
        events: [
          threadCreatedEvent({
            id: "event:foundation-cross-thread:parent",
            thread: parentThread,
            now,
          }),
          threadCreatedEvent({
            id: "event:foundation-cross-thread:child",
            thread: childThread,
            now,
          }),
          testEvents.subagentUpdated({
            id: "event:foundation-cross-thread:subagent",
            nodeId: subagentId,
            providerInstanceId,
            occurredAt: now,
            payload: subagentFixture({
              id: subagentId,
              threadId: parentThreadId,
              runId: null,
              parentNodeId: NodeId.make("node:foundation-cross-thread:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              providerThreadId: childProviderThreadId,
              childThreadId,
              prompt: "Inspect the child flow",
              title: "Cross-thread child",
              model: modelSelection.model,
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            }),
          }),
          {
            id: EventId.make("event:foundation-cross-thread:spawn-transfer"),
            type: "context-transfer.created",
            threadId: childThreadId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: spawnTransferId,
              type: "subagent_spawn",
              sourceThreadId: parentThreadId,
              targetThreadId: childThreadId,
              sourcePoint: { threadId: parentThreadId },
              basePoint: null,
              sourceProviderInstanceId: providerInstanceId,
              targetProviderInstanceId: providerInstanceId,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "agent",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
          testEvents.providerThreadUpdated({
            id: "event:foundation-cross-thread:provider-thread",
            threadId: parentThreadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: providerThreadFixture({
              id: childProviderThreadId,
              driver: providerDriver,
              providerInstanceId,
              appThreadId: childThreadId,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              createdAt: now,
            }),
          }),
          {
            id: EventId.make("event:foundation-cross-thread:result-transfer"),
            type: "context-transfer.created",
            threadId: parentThreadId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: resultTransferId,
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { threadId: childThreadId },
              basePoint: null,
              sourceProviderInstanceId: providerInstanceId,
              targetProviderInstanceId: providerInstanceId,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "system",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
        ],
      });

      const assertCrossThreadProjection = Effect.gen(function* () {
        const parent = yield* projectionStore.getThreadProjection(parentThreadId);
        const child = yield* projectionStore.getThreadProjection(childThreadId);
        const expectedTransferIds = [spawnTransferId, resultTransferId].toSorted();
        assert.deepEqual(
          parent.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          child.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          parent.providerThreads.map((providerThread) => providerThread.id),
          [childProviderThreadId],
        );
        assert.equal(child.thread.activeProviderThreadId, childProviderThreadId);
      });

      yield* assertCrossThreadProjection;
      assert.isTrue((yield* maintenance.verify).valid);
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
        WHERE provider_thread_id = ${childProviderThreadId}
      `;
      assert.deepEqual(
        new Set((yield* maintenance.verify).unreadableThreadIds),
        new Set([parentThreadId, childThreadId]),
      );
      assert.isTrue((yield* maintenance.rebuild).valid);
      yield* assertCrossThreadProjection;
    }),
  );

  it.effect(
    "rolls back events, projections, receipts, and effects after a projection failure",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const commandId = CommandId.make("command:foundation-atomic-failure");
        const threadId = ThreadId.make("thread:foundation-atomic-failure");
        const run = (index: number) =>
          runFixture({
            id: RunId.make(`run:foundation-atomic-failure:${index}`),
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            userMessageId: MessageId.make(`message:foundation-atomic-failure:${index}`),
            status: "queued" as const,
            requestedAt: now,
          });
        const events = [1, 2].map(
          (index) =>
            ({
              id: EventId.make(`event:foundation-atomic-failure:${index}`),
              type: "run.created",
              threadId,
              occurredAt: now,
              payload: run(index),
            }) satisfies OrchestrationV2DomainEvent,
        );

        const exit = yield* Effect.exit(
          eventSink.commitCommand({
            commandId,
            threadId,
            commandType: "run.atomicity-test",
            acceptedAt: now,
            events,
            effects: [
              {
                id: "effect:foundation-atomic-failure",
                commandId,
                threadId,
                request: {
                  type: "provider-turn.start",
                  runId: RunId.make("run:foundation-atomic-failure"),
                },
              },
            ],
          }),
        );
        assert.equal(exit._tag, "Failure");
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        assert.deepEqual(
          yield* eventStore.readByCommandId({ commandId }).pipe(
            Stream.runCollect,
            Effect.map((events) => Array.from(events)),
          ),
          [],
        );
        const runRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
      `;
        assert.equal(runRows[0]?.count, 0);
      }),
  );

  it.effect("replays every command event across bounded persistence pages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventStore = yield* EventStore.EventStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const occurredAt = DateTime.formatIso(now);
      const commandId = CommandId.make("command:paged-command-replay");
      const exactPageCommandId = CommandId.make("command:paged-command-replay:exact");
      const emptyCommandId = CommandId.make("command:paged-command-replay:empty");
      const threadId = "thread:paged-command-replay";

      const eventRow = (
        ordinal: number,
        input: {
          readonly commandId?: string | null;
          readonly aggregateKind?: "project" | "thread";
          readonly streamId?: string;
          readonly version?: number;
        } = {},
      ) => ({
        event_id: `event:paged-command-replay:${ordinal}`,
        aggregate_kind: input.aggregateKind ?? "thread",
        stream_id: input.streamId ?? threadId,
        stream_version: ordinal,
        event_type: "provider-session.detached",
        occurred_at: occurredAt,
        command_id: input.commandId ?? null,
        causation_event_id: null,
        correlation_id: null,
        actor_kind: "server",
        payload_json: JSON.stringify({
          providerSessionId: `session:paged-command-replay:${ordinal}`,
          detachedAt: occurredAt,
        }),
        metadata_json: "{}",
        application_event_version: input.version ?? 2,
      });

      const matchingCount = 1_001;
      const rows: Array<ReturnType<typeof eventRow>> = [];
      let ordinal = 0;
      for (let index = 0; index < matchingCount; index += 1) {
        rows.push(eventRow(++ordinal, { commandId }));
        if (index % 2 === 0) {
          rows.push(eventRow(++ordinal, { commandId: "command:unrelated" }));
        }
        if (index % 5 === 0) {
          rows.push(eventRow(++ordinal));
          rows.push(eventRow(++ordinal, { commandId, version: 1 }));
          rows.push(
            eventRow(++ordinal, {
              commandId,
              aggregateKind: "project",
              streamId: `project:paged-command-replay:${index}`,
            }),
          );
        }
      }
      for (let index = 0; index < 500; index += 1) {
        rows.push(eventRow(++ordinal, { commandId: exactPageCommandId }));
      }
      const inserted = yield* Effect.forEach(
        Arr.chunksOf(rows, 400),
        (chunk) =>
          sql<{
            readonly sequence: number;
            readonly command_id: string | null;
            readonly aggregate_kind: string;
            readonly application_event_version: number;
          }>`
            INSERT INTO orchestration_events ${sql.insert(chunk)}
            RETURNING sequence, command_id, aggregate_kind, application_event_version
          `,
        { concurrency: 1 },
      ).pipe(Effect.map((chunks) => chunks.flat()));
      const expectedSequences = inserted
        .filter(
          (row) =>
            row.command_id === commandId &&
            row.aggregate_kind === "thread" &&
            row.application_event_version === 2,
        )
        .map((row) => row.sequence);
      assert.lengthOf(expectedSequences, matchingCount);

      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES (
          ${commandId}, 'thread', ${threadId}, ${occurredAt},
          ${expectedSequences.at(-1)!}, 'accepted', 'thread.create'
        )
      `;

      const pageLimits: Array<number> = [];
      const recordReads: Statement.Transformer = (statement) => {
        const [query, params] = statement.compile();
        if (query.includes("FROM orchestration_events") && query.includes("command_id")) {
          const limit = params.at(-1);
          if (typeof limit === "number") {
            pageLimits.push(limit);
          }
        }
        return Effect.succeed(statement);
      };
      const collectByCommandId = (id: CommandId) =>
        eventStore.readByCommandId({ commandId: id }).pipe(
          Stream.provideService(Statement.CurrentTransformer, recordReads),
          Stream.runCollect,
          Effect.map((events) => Array.from(events)),
        );

      const replayed = yield* collectByCommandId(commandId);
      assert.deepEqual(
        replayed.map((stored) => stored.sequence),
        expectedSequences,
      );
      assert.deepEqual(pageLimits, [500, 500, 500]);

      pageLimits.length = 0;
      const exactPage = yield* collectByCommandId(exactPageCommandId);
      assert.lengthOf(exactPage, 500);
      assert.deepEqual(pageLimits, [500, 500]);

      pageLimits.length = 0;
      const empty = yield* collectByCommandId(emptyCommandId);
      assert.lengthOf(empty, 0);
      assert.deepEqual(pageLimits, [500]);

      pageLimits.length = 0;
      const retried = yield* eventSink
        .commitCommand({
          commandId,
          threadId: ThreadId.make(threadId),
          commandType: "thread.create",
          acceptedAt: now,
          events: [
            threadCreatedEvent({
              id: "event:paged-command-replay:retry",
              thread: makeThread(ThreadId.make(threadId), now),
              now,
            }),
          ],
          effects: [],
        })
        .pipe(Effect.provideService(Statement.CurrentTransformer, recordReads));
      assert.isFalse(retried.committed);
      assert.equal(retried.receipt.resultSequence, expectedSequences.at(-1));
      assert.deepEqual(
        retried.storedEvents.map((stored) => stored.sequence),
        expectedSequences,
      );
      assert.deepEqual(pageLimits, [500, 500, 500]);
    }),
  );
});
