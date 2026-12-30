import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  OrchestrationV2ThreadStreamItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { EVENT_LOG_PRUNED_THROUGH } from "../persistence/OrchestrationEventStore.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  runFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
};

function makeThread(
  threadId: ThreadId,
  now: DateTime.Utc,
  parentThreadId: ThreadId | null = null,
): OrchestrationV2AppThread {
  return threadFixture({
    id: threadId,
    projectId: ProjectId.make("project:event-sink-test"),
    title: `Thread ${threadId}`,
    providerInstanceId,
    modelSelection,
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: parentThreadId ?? threadId,
    },
    createdAt: now,
  });
}

function makeRun(
  id: RunId,
  threadId: ThreadId,
  activeAttemptId: RunAttemptId,
  status: "starting" | "running",
  now: DateTime.Utc,
): OrchestrationV2Run {
  return runFixture({
    id,
    threadId,
    providerInstanceId,
    modelSelection,
    userMessageId: MessageId.make(`message:${id}`),
    activeAttemptId,
    status,
    queuePosition: null,
    requestedAt: now,
    startedAt: status === "running" ? now : null,
  });
}

function makeTestEventSink(options: {
  readonly pausePublishEventId: EventId;
  readonly signalTxEventId: EventId;
  readonly firstInPublish: Deferred.Deferred<void>;
  readonly releaseFirstPublish: Deferred.Deferred<void>;
  readonly secondInTransaction: Deferred.Deferred<void>;
}) {
  const database = SqliteTestkit.layerMemory;
  const eventStore = EventStoreTestkit.layer.pipe(Layer.provideMerge(database));
  const projectionStore = ProjectionStore.layer.pipe(Layer.provideMerge(database));
  const instrumentedEventStore = Layer.effect(
    EventStore.EventStoreV2,
    Effect.gen(function* () {
      const delegate = yield* EventStore.EventStoreV2;
      return EventStore.EventStoreV2.of({
        ...delegate,
        append: (input) =>
          delegate
            .append(input)
            .pipe(
              Effect.tap(() =>
                input.events.some((event) => event.id === options.signalTxEventId)
                  ? Deferred.succeed(options.secondInTransaction, undefined)
                  : Effect.void,
              ),
            ),
        publishCommitted: (events) =>
          events.some(
            (stored) => "event" in stored && stored.event.id === options.pausePublishEventId,
          )
            ? Deferred.succeed(options.firstInPublish, undefined).pipe(
                Effect.andThen(Deferred.await(options.releaseFirstPublish)),
                Effect.andThen(delegate.publishCommitted(events)),
              )
            : delegate.publishCommitted(events),
      });
    }),
  ).pipe(Layer.provide(eventStore));

  return EventSink.layerFromStores.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        instrumentedEventStore,
        projectionStore,
        EffectOutbox.layer.pipe(Layer.provide(database)),
        CommandReceiptStore.layer.pipe(Layer.provide(database)),
        ProjectStore.layer.pipe(Layer.provide(database)),
        TurnItemPositionStore.layer.pipe(Layer.provide(database)),
        ThreadViewers.layer,
      ),
    ),
  );
}

it.effect(
  "computes run ledger notifications inside the write transaction so concurrent child updates cannot deadlock publishLane",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("thread:ledger-deadlock:parent");
      const child1Id = ThreadId.make("thread:ledger-deadlock:child-1");
      const child2Id = ThreadId.make("thread:ledger-deadlock:child-2");
      const run1Id = RunId.make("run:ledger-deadlock:1");
      const run2Id = RunId.make("run:ledger-deadlock:2");
      const attempt1Id = RunAttemptId.make("attempt:ledger-deadlock:1");
      const attempt2Id = RunAttemptId.make("attempt:ledger-deadlock:2");
      const run1RunningEventId = EventId.make("event:ledger-deadlock:run-1:running");
      const run2RunningEventId = EventId.make("event:ledger-deadlock:run-2:running");

      const firstInPublish = yield* Deferred.make<void>();
      const releaseFirstPublish = yield* Deferred.make<void>();
      const secondInTransaction = yield* Deferred.make<void>();

      const layer = makeTestEventSink({
        pausePublishEventId: run1RunningEventId,
        signalTxEventId: run2RunningEventId,
        firstInPublish,
        releaseFirstPublish,
        secondInTransaction,
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          testEvents.threadCreated({
            id: "event:ledger-deadlock:parent",
            threadId: parentId,
            providerInstanceId,
            occurredAt: now,
            payload: makeThread(parentId, now),
          }),
          testEvents.threadCreated({
            id: "event:ledger-deadlock:child-1",
            threadId: child1Id,
            providerInstanceId,
            occurredAt: now,
            payload: makeThread(child1Id, now, parentId),
          }),
          testEvents.threadCreated({
            id: "event:ledger-deadlock:child-2",
            threadId: child2Id,
            providerInstanceId,
            occurredAt: now,
            payload: makeThread(child2Id, now, parentId),
          }),
          testEvents.runCreated({
            id: "event:ledger-deadlock:run-1:starting",
            threadId: child1Id,
            runId: run1Id,
            providerInstanceId,
            occurredAt: now,
            payload: makeRun(run1Id, child1Id, attempt1Id, "starting", now),
          }),
          testEvents.runCreated({
            id: "event:ledger-deadlock:run-2:starting",
            threadId: child2Id,
            runId: run2Id,
            providerInstanceId,
            occurredAt: now,
            payload: makeRun(run2Id, child2Id, attempt2Id, "starting", now),
          }),
        ];
        yield* eventSink.write({ events: seedEvents });

        const ledgerReady = yield* Deferred.make<void>();
        const ledgerUpdated = yield* Deferred.make<void>();
        let ledgerTicks = 0;
        const ledgerFiber = yield* eventSink.streamRunLedgerChanges(parentId).pipe(
          Stream.runForEach(() =>
            Effect.suspend(() => {
              ledgerTicks += 1;
              return ledgerTicks === 1
                ? Deferred.succeed(ledgerReady, undefined)
                : Deferred.succeed(ledgerUpdated, undefined);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(ledgerReady);

        // Fork detached so a deadlock regression fails cleanly on the TestClock timeout below.
        const first = yield* eventSink
          .writeIfRunCurrent({
            threadId: child1Id,
            runId: run1Id,
            activeAttemptId: attempt1Id,
            expectedStatus: "starting",
            events: [
              testEvents.runUpdated({
                id: run1RunningEventId,
                threadId: child1Id,
                runId: run1Id,
                providerInstanceId,
                occurredAt: now,
                payload: makeRun(run1Id, child1Id, attempt1Id, "running", now),
              }),
            ],
          })
          .pipe(Effect.forkDetach);
        yield* Deferred.await(firstInPublish);

        const second = yield* eventSink
          .writeIfRunCurrent({
            threadId: child2Id,
            runId: run2Id,
            activeAttemptId: attempt2Id,
            expectedStatus: "starting",
            events: [
              testEvents.runUpdated({
                id: run2RunningEventId,
                threadId: child2Id,
                runId: run2Id,
                providerInstanceId,
                occurredAt: now,
                payload: makeRun(run2Id, child2Id, attempt2Id, "running", now),
              }),
            ],
          })
          .pipe(Effect.forkDetach);
        yield* Deferred.await(secondInTransaction);
        yield* Deferred.succeed(releaseFirstPublish, undefined);

        const both = yield* Effect.all([Fiber.join(first), Fiber.join(second)], {
          concurrency: "unbounded",
        }).pipe(Effect.timeoutOption("5 seconds"), Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        const joined = yield* Fiber.join(both);
        if (Option.isNone(joined)) {
          return assert.fail(
            "concurrent EventSink writes deadlocked while run ledger notifications were active",
          );
        }
        assert.isTrue(joined.value[0].committed);
        assert.isTrue(joined.value[1].committed);
        yield* Deferred.await(ledgerUpdated);
        yield* Fiber.interrupt(ledgerFiber);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "computes run ledger notifications inside provider batches without deadlocking concurrent writers",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("thread:ledger-batch:parent");
      const child1Id = ThreadId.make("thread:ledger-batch:child-1");
      const child2Id = ThreadId.make("thread:ledger-batch:child-2");
      const run1Id = RunId.make("run:ledger-batch:1");
      const run2Id = RunId.make("run:ledger-batch:2");
      const attempt1Id = RunAttemptId.make("attempt:ledger-batch:1");
      const attempt2Id = RunAttemptId.make("attempt:ledger-batch:2");
      const run1RunningEventId = EventId.make("event:ledger-batch:run-1:running");
      const run2RunningEventId = EventId.make("event:ledger-batch:run-2:running");

      const firstInPublish = yield* Deferred.make<void>();
      const releaseFirstPublish = yield* Deferred.make<void>();
      const secondInTransaction = yield* Deferred.make<void>();

      const layer = makeTestEventSink({
        pausePublishEventId: run1RunningEventId,
        signalTxEventId: run2RunningEventId,
        firstInPublish,
        releaseFirstPublish,
        secondInTransaction,
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        yield* eventSink.write({
          events: [
            testEvents.threadCreated({
              id: "event:ledger-batch:parent",
              threadId: parentId,
              providerInstanceId,
              occurredAt: now,
              payload: makeThread(parentId, now),
            }),
            testEvents.threadCreated({
              id: "event:ledger-batch:child-1",
              threadId: child1Id,
              providerInstanceId,
              occurredAt: now,
              payload: makeThread(child1Id, now, parentId),
            }),
            testEvents.threadCreated({
              id: "event:ledger-batch:child-2",
              threadId: child2Id,
              providerInstanceId,
              occurredAt: now,
              payload: makeThread(child2Id, now, parentId),
            }),
            testEvents.runCreated({
              id: "event:ledger-batch:run-1:starting",
              threadId: child1Id,
              runId: run1Id,
              providerInstanceId,
              occurredAt: now,
              payload: makeRun(run1Id, child1Id, attempt1Id, "starting", now),
            }),
            testEvents.runCreated({
              id: "event:ledger-batch:run-2:starting",
              threadId: child2Id,
              runId: run2Id,
              providerInstanceId,
              occurredAt: now,
              payload: makeRun(run2Id, child2Id, attempt2Id, "starting", now),
            }),
          ],
        });

        const ledgerReady = yield* Deferred.make<void>();
        const ledgerUpdated = yield* Deferred.make<void>();
        let ledgerTicks = 0;
        const ledgerFiber = yield* eventSink.streamRunLedgerChanges(parentId).pipe(
          Stream.runForEach(() =>
            Effect.suspend(() => {
              ledgerTicks += 1;
              return ledgerTicks === 1
                ? Deferred.succeed(ledgerReady, undefined)
                : Deferred.succeed(ledgerUpdated, undefined);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(ledgerReady);

        const first = yield* eventSink
          .withProviderBatch(
            eventSink.write({
              events: [
                testEvents.runUpdated({
                  id: run1RunningEventId,
                  threadId: child1Id,
                  runId: run1Id,
                  providerInstanceId,
                  occurredAt: now,
                  payload: makeRun(run1Id, child1Id, attempt1Id, "running", now),
                }),
              ],
            }),
          )
          .pipe(Effect.forkDetach);
        yield* Deferred.await(firstInPublish);

        const second = yield* eventSink
          .write({
            events: [
              testEvents.runUpdated({
                id: run2RunningEventId,
                threadId: child2Id,
                runId: run2Id,
                providerInstanceId,
                occurredAt: now,
                payload: makeRun(run2Id, child2Id, attempt2Id, "running", now),
              }),
            ],
          })
          .pipe(Effect.forkDetach);
        yield* Deferred.await(secondInTransaction);
        yield* Deferred.succeed(releaseFirstPublish, undefined);

        const both = yield* Effect.all([Fiber.join(first), Fiber.join(second)], {
          concurrency: "unbounded",
        }).pipe(Effect.timeoutOption("5 seconds"), Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        const joined = yield* Fiber.join(both);
        if (Option.isNone(joined)) {
          return assert.fail(
            "provider batch publish deadlocked with a concurrent EventSink writer",
          );
        }
        assert.strictEqual(joined.value[0].length, 1);
        assert.strictEqual(joined.value[1].length, 1);
        yield* Deferred.await(ledgerUpdated);
        yield* Fiber.interrupt(ledgerFiber);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("an interrupted command still signals every effect its commit cancelled", () => {
  const signalling = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const database = SqliteTestkit.layerMemory;
  // Holds the window between the durable cancellation and telling the worker about it.
  const outbox = Layer.effect(
    EffectOutbox.EffectOutboxV2,
    Effect.map(EffectOutbox.EffectOutboxV2, (delegate) => ({
      ...delegate,
      signalCancellations: (effectIds: ReadonlyArray<string>) =>
        Deferred.succeed(signalling, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(delegate.signalCancellations(effectIds)),
        ),
    })),
  ).pipe(Layer.provide(EffectOutbox.layer), Layer.provide(database));
  const layer = EventSink.layerFromStores.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        outbox,
        EventStoreTestkit.layer.pipe(Layer.provide(database)),
        ProjectionStore.layer.pipe(Layer.provide(database)),
        CommandReceiptStore.layer.pipe(Layer.provide(database)),
        ProjectStore.layer.pipe(Layer.provide(database)),
        TurnItemPositionStore.layer.pipe(Layer.provide(database)),
        ThreadViewers.layer,
      ),
    ),
  );
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const effects = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:cancel:parent");
    const sideChatId = ThreadId.make("thread:cancel:side-chat");
    const effectIds = [threadId, sideChatId].map((id) => `effect:${id}`);
    yield* effects.enqueue(
      [threadId, sideChatId].map((id) => ({
        id: `effect:${id}`,
        commandId: CommandId.make(`command:${id}`),
        threadId: id,
        request: { type: "provider-runtime.continue" as const, sourceRunId: RunId.make("run") },
      })),
    );
    const signalled = yield* Effect.forEach(effectIds, effects.awaitCancellation, {
      concurrency: "unbounded",
    }).pipe(Effect.forkScoped({ startImmediately: true }));

    // Records no event, like a repeated Stop.
    const commit = yield* eventSink
      .commitCommand({
        commandId: CommandId.make("command:cancel"),
        threadId,
        commandType: "thread.stop",
        acceptedAt: yield* DateTime.now,
        events: [],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "Stopped",
        },
        cancelUnsettledThreadIds: [sideChatId],
      })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(signalling);
    const interrupted = yield* Fiber.interrupt(commit).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(interrupted);
    yield* Fiber.join(signalled);
    for (const id of effectIds) {
      assert.equal(Option.getOrThrow(yield* effects.get(id)).status, "cancelled");
    }
  }).pipe(Effect.provide(layer));
});

const layerRosterTest = Layer.suspend(() => {
  const database = SqliteTestkit.layerMemory;
  return EventSink.layerFromStores.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        EventStoreTestkit.layer.pipe(Layer.provide(database)),
        ProjectionStore.layer.pipe(Layer.provide(database)),
        EffectOutbox.layer.pipe(Layer.provide(database)),
        CommandReceiptStore.layer.pipe(Layer.provide(database)),
        ProjectStore.layer.pipe(Layer.provide(database)),
        TurnItemPositionStore.layer.pipe(Layer.provide(database)),
        ThreadViewers.layer,
      ),
    ),
  );
});

it.effect("accepts missing provider thread defaults but rejects a stale concurrent edit", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:provider-cas");
    const original = providerThreadFixture({
      id: ProviderThreadId.make("provider-thread:cas"),
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId,
      appThreadId: threadId,
      status: "active",
      createdAt: now,
    });
    const update = (id: string, payload: typeof original) =>
      testEvents.providerThreadUpdated({ id, threadId, occurredAt: now, payload });
    yield* sink.write({
      events: [
        testEvents.threadCreated({
          id: "event:cas:thread",
          occurredAt: now,
          payload: makeThread(threadId, now),
        }),
        update("event:cas:original", original),
      ],
    });
    yield* sql`UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = json_remove(payload_json, '$.pendingBackgroundTasks', '$.contextUsage', '$.nativeMetadata', '$.goal')
      WHERE provider_thread_id = ${original.id}`;
    const read = projections
      .getThreadProjection(threadId)
      .pipe(Effect.map(({ providerThreads }) => providerThreads[0]!));
    const expected = yield* read;
    assert.deepEqual(expected.pendingBackgroundTasks, []);
    const first = yield* sink.writeIfProviderThreadUnchanged({
      expected,
      events: [update("event:cas:first", { ...expected, status: "idle" })],
    });
    assert.isTrue(first.committed);
    const stale = yield* sink.writeIfProviderThreadUnchanged({
      expected,
      events: [update("event:cas:stale", { ...expected, status: "closed" })],
    });
    assert.isFalse(stale.committed);
    assert.isEmpty(stale.storedEvents);
    assert.equal((yield* read).status, "idle");

    // The caller can also hold a pre-decode snapshot while the row includes the defaults.
    const retry = yield* sink.writeIfProviderThreadUnchanged({
      expected: { ...original, status: "idle" },
      events: [update("event:cas:retry", { ...expected, status: "closed" })],
    });
    assert.isTrue(retry.committed);
    assert.equal((yield* read).status, "closed");
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("stores only an older run's roster, and only until the newer turn exists", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:roster-before-turn");
    const providerThreadId = ProviderThreadId.make("provider-thread:roster-before-turn");
    const oldAttemptId = RunAttemptId.make("attempt:roster-before-turn:1");
    const newAttemptId = RunAttemptId.make("attempt:roster-before-turn:2");
    const oldRun = {
      ...makeRun(RunId.make("run:roster-before-turn:1"), threadId, oldAttemptId, "running", now),
      providerThreadId,
      status: "completed" as const,
    };
    const newRun = {
      ...makeRun(RunId.make("run:roster-before-turn:2"), threadId, newAttemptId, "running", now),
      providerThreadId,
      ordinal: 2,
    };
    const task = { taskId: "build", kind: "command" as const, runId: oldRun.id };
    const claimed = providerThreadFixture({
      id: providerThreadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId,
      appThreadId: threadId,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 2,
      createdAt: now,
      pendingBackgroundTasks: [task],
    });
    const providerThreadEvent = (id: string, payload: typeof claimed) =>
      testEvents.providerThreadUpdated({ id, threadId, occurredAt: now, payload });
    yield* eventSink.write({
      events: [
        testEvents.threadCreated({
          id: "event:roster-before-turn:thread",
          occurredAt: now,
          payload: makeThread(threadId, now),
        }),
        testEvents.runCreated({
          id: "event:roster-before-turn:run-1",
          occurredAt: now,
          payload: oldRun,
        }),
        testEvents.runCreated({
          id: "event:roster-before-turn:run-2",
          occurredAt: now,
          payload: newRun,
        }),
        providerThreadEvent("event:roster-before-turn:claimed", claimed),
      ],
    });
    const writeFromOldRun = (
      suffix: string,
      pendingBackgroundTasks: ReadonlyArray<typeof task>,
      activeAttemptId = oldAttemptId,
    ) =>
      eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId: oldRun.id,
        activeAttemptId,
        expectedLastRunOrdinal: 1,
        events: [
          providerThreadEvent(`event:roster-before-turn:${suffix}`, {
            ...claimed,
            status: "idle",
            lastRunOrdinal: 1,
            pendingBackgroundTasks,
          }),
        ],
      });
    const stored = projectionStore
      .getThreadProjection(threadId)
      .pipe(Effect.map((projection) => projection.providerThreads[0]));

    assert.isFalse((yield* writeFromOldRun("superseded", [], newAttemptId)).committed);
    assert.deepEqual((yield* stored)?.pendingBackgroundTasks, [task]);

    assert.isTrue((yield* writeFromOldRun("clear", [])).committed);
    const cleared = yield* stored;
    assert.deepEqual(cleared?.pendingBackgroundTasks, []);
    assert.equal(cleared?.lastRunOrdinal, 2);
    assert.equal(cleared?.status, "active");

    yield* eventSink.write({
      events: [
        testEvents.providerTurnUpdated({
          id: "event:roster-before-turn:turn",
          threadId,
          runId: newRun.id,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:roster-before-turn"),
            providerThreadId,
            nodeId: NodeId.make("node:roster-before-turn"),
            runAttemptId: newAttemptId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        }),
      ],
    });
    assert.isFalse((yield* writeFromOldRun("late", [task])).committed);
    assert.deepEqual((yield* stored)?.pendingBackgroundTasks, []);
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("applies what the provider load found and dropped to the stored roster", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:roster-load");
    const providerThreadId = ProviderThreadId.make("provider-thread:roster-load");
    const attemptId = RunAttemptId.make("attempt:roster-load");
    const run = {
      ...makeRun(RunId.make("run:roster-load"), threadId, attemptId, "starting", now),
      providerThreadId,
    };
    const task = (taskId: string) => ({ taskId, kind: "command" as const, runId: run.id });
    const stored = providerThreadFixture({
      id: providerThreadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId,
      appThreadId: threadId,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      createdAt: now,
      pendingBackgroundTasks: [task("kept"), task("dropped"), task("reported-since")],
    });
    yield* eventSink.write({
      events: [
        testEvents.threadCreated({
          id: "event:roster-load:thread",
          occurredAt: now,
          payload: makeThread(threadId, now),
        }),
        testEvents.runCreated({ id: "event:roster-load:run", occurredAt: now, payload: run }),
        testEvents.providerThreadUpdated({
          id: "event:roster-load:stored",
          threadId,
          occurredAt: now,
          payload: stored,
        }),
      ],
    });
    const writeStarting = (
      suffix: string,
      loaded: ReadonlyArray<ReturnType<typeof task>>,
      loadedFromBackgroundTasks?: ReadonlyArray<ReturnType<typeof task>>,
    ) =>
      eventSink.writeIfRunCurrent({
        threadId,
        runId: run.id,
        activeAttemptId: attemptId,
        expectedStatus: "starting",
        ...(loadedFromBackgroundTasks === undefined ? {} : { loadedFromBackgroundTasks }),
        events: [
          testEvents.providerThreadUpdated({
            id: `event:roster-load:${suffix}`,
            threadId,
            occurredAt: now,
            payload: { ...stored, pendingBackgroundTasks: loaded },
          }),
        ],
      });
    const storedTaskIds = projectionStore
      .getThreadProjection(threadId)
      .pipe(
        Effect.map(({ providerThreads }) =>
          providerThreads[0]?.pendingBackgroundTasks?.map((entry) => entry.taskId),
        ),
      );

    const written = yield* writeStarting(
      "running",
      [task("kept"), task("ended-since"), task("found")],
      [task("kept"), task("dropped"), task("ended-since")],
    );
    assert.isTrue(written.committed);
    const merged = ["kept", "reported-since", "found"];
    assert.deepEqual(yield* storedTaskIds, merged);

    yield* writeStarting("empty", [], []);
    assert.deepEqual(yield* storedTaskIds, merged);
    // A start that settles without a load carries only its own old snapshot.
    yield* writeStarting("no-load", [task("ended-since")]);
    assert.deepEqual(yield* storedTaskIds, merged);
  }).pipe(Effect.provide(layerRosterTest)),
);

type DeliveryRecord = { readonly nativeThreadId: string; readonly instructions: string };

/** A provider thread whose stored `deliveredInstructions` a compaction can drop. */
const makeDeliveryHarness = Effect.fnUntraced(function* (
  name: string,
  status: "starting" | "running",
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const start = yield* DateTime.now;
  const at = (milliseconds: number) => DateTime.add(start, { milliseconds });
  const threadId = ThreadId.make(`thread:${name}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
  const attemptId = RunAttemptId.make(`attempt:${name}`);
  const run = {
    ...makeRun(RunId.make(`run:${name}`), threadId, attemptId, status, start),
    providerThreadId,
  };
  const record: DeliveryRecord = { nativeThreadId: "native", instructions: "digest" };
  const driver = ProviderDriverKind.make("acp");
  const snapshot = (
    milliseconds: number,
    deliveredInstructions: DeliveryRecord | undefined,
    nativeId = "native",
  ) =>
    providerThreadFixture({
      id: providerThreadId,
      driver,
      providerInstanceId,
      appThreadId: threadId,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      nativeThreadRef: { driver, nativeId, strength: "strong" },
      nativeMetadata: {
        title: "Kept",
        ...(deliveredInstructions === undefined ? {} : { deliveredInstructions }),
      },
      createdAt: start,
      updatedAt: at(milliseconds),
    });
  let eventCount = 0;
  const update = (payload: ReturnType<typeof snapshot>, fromRun: boolean) =>
    testEvents.providerThreadUpdated({
      id: `event:${name}:${++eventCount}`,
      threadId,
      ...(fromRun ? { runId: run.id } : {}),
      occurredAt: payload.updatedAt,
      payload,
    });
  const guard = { threadId, runId: run.id, activeAttemptId: attemptId };
  yield* eventSink.write({
    events: [
      testEvents.threadCreated({
        id: `event:${name}:thread`,
        occurredAt: start,
        payload: makeThread(threadId, start),
      }),
      testEvents.runCreated({ id: `event:${name}:run`, occurredAt: start, payload: run }),
    ],
  });
  return {
    record,
    snapshot,
    /** The adapter's session-scoped report, which no run owns. */
    report: (payload: ReturnType<typeof snapshot>) =>
      eventSink.write({ events: [update(payload, false)] }),
    fromRun: (payload: ReturnType<typeof snapshot>) =>
      eventSink.writeIfRunCurrent({
        ...guard,
        expectedStatus: "running",
        events: [update(payload, true)],
      }),
    afterTerminal: (payload: ReturnType<typeof snapshot>) =>
      eventSink.writeIfProviderThreadOwner({
        ...guard,
        providerThreadId,
        expectedLastRunOrdinal: 1,
        events: [update(payload, true)],
      }),
    /** Startup and settlement write the thread they read earlier, together with the run. */
    withRun: (
      payload: ReturnType<typeof snapshot>,
      expectedStatus: "starting" | "running",
      nextStatus: "running" | "completed",
    ) =>
      eventSink.writeIfRunCurrent({
        ...guard,
        expectedStatus,
        events: [
          testEvents.runUpdated({
            id: `event:${name}:${++eventCount}`,
            occurredAt: payload.updatedAt,
            payload: { ...run, status: nextStatus },
          }),
          update(payload, false),
        ],
      }),
    command: (payload: ReturnType<typeof snapshot>) =>
      eventSink.commitCommand({
        commandId: CommandId.make(`command:${name}`),
        commandType: "message.dispatch",
        threadId,
        acceptedAt: payload.updatedAt,
        events: [update(payload, false)],
        effects: [],
      }),
    stored: projections
      .getThreadProjection(threadId)
      .pipe(Effect.map(({ providerThreads }) => providerThreads[0]!)),
  };
});

it.effect("a run's older snapshots never restore instructions a compaction dropped", () =>
  Effect.gen(function* () {
    // The run snapshots the thread at t=0 and at its close (t=10); an idle compaction drops the
    // record at t=11; the run settles at t=15 from its closing snapshot.
    const reportFirst = yield* makeDeliveryHarness("report-first", "running");
    const { record, snapshot } = reportFirst;
    yield* reportFirst.fromRun(snapshot(0, record));
    yield* reportFirst.report(snapshot(11, undefined));
    // Two queued snapshots, so the first must not make the second look newer than the report.
    assert.isTrue((yield* reportFirst.fromRun(snapshot(5, record))).committed);
    assert.isTrue((yield* reportFirst.fromRun(snapshot(10, record))).committed);
    assert.deepEqual((yield* reportFirst.stored).nativeMetadata, { title: "Kept" });
    const settled = yield* reportFirst.withRun(snapshot(15, record), "running", "completed");
    assert.isTrue(settled.committed);
    assert.deepEqual((yield* reportFirst.stored).nativeMetadata, { title: "Kept" });

    const settlementFirst = yield* makeDeliveryHarness("settlement-first", "running");
    yield* settlementFirst.fromRun(settlementFirst.snapshot(10, record));
    yield* settlementFirst.withRun(settlementFirst.snapshot(15, record), "running", "completed");
    assert.deepEqual((yield* settlementFirst.stored).nativeMetadata?.deliveredInstructions, record);
    yield* settlementFirst.report(settlementFirst.snapshot(11, undefined));
    assert.deepEqual((yield* settlementFirst.stored).nativeMetadata, { title: "Kept" });
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("a run's newer snapshot replaces the stored delivery record", () =>
  Effect.gen(function* () {
    const harness = yield* makeDeliveryHarness("newer-snapshot", "running");
    const { record, snapshot } = harness;
    const replaced = { ...record, instructions: "newer" };
    yield* harness.fromRun(snapshot(0, record));
    yield* harness.fromRun(snapshot(5, replaced));
    assert.deepEqual((yield* harness.stored).nativeMetadata?.deliveredInstructions, replaced);
    // Settlement from a snapshot without the newer record keeps the stored one.
    yield* harness.withRun(snapshot(15, record), "running", "completed");
    assert.deepEqual((yield* harness.stored).nativeMetadata?.deliveredInstructions, replaced);
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("startup keeps a compaction that landed after it read the thread", () =>
  Effect.gen(function* () {
    const compacted = yield* makeDeliveryHarness("startup-compacted", "starting");
    const { record, snapshot } = compacted;
    yield* compacted.report(snapshot(0, record));
    yield* compacted.report(snapshot(5, undefined));
    const started = yield* compacted.withRun(snapshot(10, record), "starting", "running");
    assert.isTrue(started.committed);
    // The start hands the committed payload to the adapter.
    const committed = started.storedEvents.flatMap(({ event }) =>
      event.type === "provider-thread.updated" ? [event.payload.nativeMetadata] : [],
    );
    assert.deepEqual(committed, [{ title: "Kept" }]);
    assert.deepEqual((yield* compacted.stored).nativeMetadata, { title: "Kept" });

    // Loading the session can find the loss itself, before any report is stored.
    const lostOnLoad = yield* makeDeliveryHarness("startup-lost-on-load", "starting");
    yield* lostOnLoad.report(lostOnLoad.snapshot(0, record));
    yield* lostOnLoad.withRun(lostOnLoad.snapshot(10, undefined), "starting", "running");
    assert.deepEqual((yield* lostOnLoad.stored).nativeMetadata, { title: "Kept" });

    // A replacement native session carries its own record.
    const replaced = yield* makeDeliveryHarness("startup-replaced", "starting");
    const fresh = { nativeThreadId: "fresh", instructions: "fresh-digest" };
    yield* replaced.report(replaced.snapshot(0, undefined));
    yield* replaced.withRun(replaced.snapshot(10, fresh, "fresh"), "starting", "running");
    assert.deepEqual((yield* replaced.stored).nativeMetadata?.deliveredInstructions, fresh);
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect(
  "a run's reports after its terminal can drop the delivery record but not restore it",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeDeliveryHarness("after-terminal", "running");
      const { record, snapshot } = harness;
      yield* harness.fromRun(snapshot(10, record));
      yield* harness.withRun(snapshot(15, record), "running", "completed");
      // Reported before the settlement was stored, so it looks older than the settled row.
      assert.isTrue((yield* harness.afterTerminal(snapshot(12, undefined))).committed);
      assert.deepEqual((yield* harness.stored).nativeMetadata, { title: "Kept" });
      assert.isTrue((yield* harness.afterTerminal(snapshot(11, record))).committed);
      assert.deepEqual((yield* harness.stored).nativeMetadata, { title: "Kept" });
    }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("a command planned before a compaction does not restore the delivery record", () =>
  Effect.gen(function* () {
    const harness = yield* makeDeliveryHarness("planned-command", "running");
    const { record, snapshot } = harness;
    yield* harness.report(snapshot(0, record));
    yield* harness.report(snapshot(5, undefined));
    assert.isTrue((yield* harness.command(snapshot(10, record))).committed);
    assert.deepEqual((yield* harness.stored).nativeMetadata, { title: "Kept" });
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("streams reactors every event they read in commit order across replay and live", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:reactor-stream");
    const run = makeRun(
      RunId.make("run:reactor-stream"),
      threadId,
      RunAttemptId.make("attempt:reactor-stream"),
      "running",
      now,
    );
    const message = (id: string) =>
      testEvents.messageUpdated({
        id: `event:reactor-stream:${id}`,
        threadId,
        occurredAt: now,
        payload: messageFixture({
          id: MessageId.make("message:reactor-stream"),
          threadId,
          role: "assistant",
          text: id,
          streaming: true,
          createdAt: now,
        }),
      });
    const nodeId = NodeId.make("node:reactor-stream");
    const node = (id: string) =>
      testEvents.nodeUpdated({
        id: `event:reactor-stream:${id}`,
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: nodeId,
          threadId,
          runId: null,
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
        },
      });
    const tool = (id: string) =>
      testEvents.turnItemUpdated({
        id: `event:reactor-stream:${id}`,
        threadId,
        occurredAt: now,
        payload: turnItemFixture({
          type: "dynamic_tool",
          id: TurnItemId.make("item:reactor-stream"),
          threadId,
          runId: null,
          nodeId: null,
          ordinal: 1,
          status: "running",
          title: id,
          toolName: "Tool",
          input: {},
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }),
      });
    const [created] = yield* eventSink.write({
      events: [
        testEvents.threadCreated({
          id: "event:reactor-stream:created",
          occurredAt: now,
          payload: makeThread(threadId, now),
        }),
      ],
    });
    const afterSequence = created!.sequence;
    // A replay page holding only streaming progress must not end the catch-up.
    const history = yield* eventSink.write({
      events: [
        ...Array.from({ length: 300 }, (_, index) =>
          index % 2 === 0 ? message(`history:${index}`) : node(`history:${index}`),
        ),
        tool("history:tool"),
        testEvents.runCreated({
          id: "event:reactor-stream:history-run",
          occurredAt: now,
          payload: run,
        }),
      ],
    });
    // The singletons check that a skipped one-event batch is not delivered.
    const liveBatches: ReadonlyArray<ReadonlyArray<OrchestrationV2DomainEvent>> = [
      [
        message("live:message"),
        tool("live:tool"),
        node("live:node"),
        testEvents.runUpdated({
          id: "event:reactor-stream:live-run",
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        }),
      ],
      [message("live:singleton")],
      [tool("live:tool-singleton")],
      [
        testEvents.runUpdated({
          id: "event:reactor-stream:last-run",
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        }),
      ],
    ];
    const readTypes = {
      withTurnItems: new Set(["run.created", "run.updated", "turn-item.updated"]),
      lifecycle: new Set(["run.created", "run.updated"]),
    };
    const reads = (
      reactor: EventSink.ReactorEventStream,
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) =>
      events
        .filter((stored) => readTypes[reactor].has(stored.event.type))
        .map((stored) => stored.sequence);
    // Drain each replay before writing, so every live event arrives through the subscription.
    const readers = {
      withTurnItems: yield* Stream.toPull(
        eventSink.stream({ afterSequence, reactor: "withTurnItems" }),
      ),
      lifecycle: yield* Stream.toPull(eventSink.stream({ afterSequence, reactor: "lifecycle" })),
    };
    const take = Effect.fnUntraced(function* (
      reactor: EventSink.ReactorEventStream,
      count: number,
    ) {
      const sequences: Array<number> = [];
      while (sequences.length < count) {
        sequences.push(...(yield* readers[reactor]).map((stored) => stored.sequence));
      }
      return sequences;
    });
    for (const reactor of ["withTurnItems", "lifecycle"] as const) {
      const expected = reads(reactor, history);
      assert.deepEqual(yield* take(reactor, expected.length), expected);
    }
    const live: Array<OrchestrationV2StoredEvent> = [];
    for (const events of liveBatches) live.push(...(yield* eventSink.write({ events })));
    for (const reactor of ["withTurnItems", "lifecycle"] as const) {
      const expected = reads(reactor, live);
      assert.deepEqual(yield* take(reactor, expected.length), expected);
    }
  }).pipe(Effect.scoped, Effect.provide(layerRosterTest)),
);

const encodeThreadStreamItem = Schema.encodeEffect(
  Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
);

it.effect("delivers a tool value JSON cannot hold in the same form live and replayed", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:tool-json");
    const [created] = yield* eventSink.write({
      events: [
        testEvents.threadCreated({
          id: "event:tool-json:created",
          occurredAt: now,
          payload: makeThread(threadId, now),
        }),
      ],
    });
    const stream = eventSink.stream({ threadId, afterSequence: created!.sequence });
    const live = yield* stream.pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }));
    yield* eventSink.write({
      events: [
        testEvents.turnItemUpdated({
          id: "event:tool-json:item",
          threadId,
          occurredAt: now,
          payload: turnItemFixture({
            type: "dynamic_tool",
            id: TurnItemId.make("item:tool-json"),
            threadId,
            runId: null,
            nodeId: null,
            ordinal: 1,
            status: "completed",
            toolName: "Tool",
            input: { a: undefined, n: Infinity },
            output: [undefined, Number.NaN, { b: undefined, c: 1 }],
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          }),
        }),
      ],
    });
    const encode = (stored: OrchestrationV2StoredEvent) =>
      encodeThreadStreamItem({ kind: "event", sequence: stored.sequence, event: stored.event });
    const emitted = Option.getOrThrow(yield* Fiber.join(live));
    const replayed = Option.getOrThrow(yield* Stream.runHead(stream));
    assert.deepInclude(emitted.event.payload, {
      input: { n: null },
      output: [null, null, { c: 1 }],
    });
    assert.deepEqual(yield* encode(emitted), yield* encode(replayed));
  }).pipe(Effect.scoped, Effect.provide(layerRosterTest)),
);

it.effect("fails with a typed error when a project command already used the command ID", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:shared-command");
    const commandId = CommandId.make("command:project-first");
    const original = yield* eventSink.commitRejectedProjectCommand({
      commandId,
      projectId: ProjectId.make("project:shared-command"),
      commandType: "project.create",
      rejectedAt: now,
      error: "Refused",
    });
    const accepted = yield* eventSink
      .commitCommand({
        commandId,
        threadId,
        commandType: "thread.create",
        acceptedAt: now,
        events: [
          testEvents.threadCreated({
            id: "event:shared-command:created",
            occurredAt: now,
            payload: makeThread(threadId, now),
          }),
        ],
        effects: [],
      })
      .pipe(Effect.flip);
    const rejected = yield* eventSink
      .commitRejectedCommand({
        commandId,
        threadId,
        commandType: "thread.create",
        rejectedAt: now,
        error: "Refused too",
      })
      .pipe(Effect.flip);
    for (const error of [accepted, rejected])
      assert.deepInclude(error, { _tag: "EventSinkWriteError", commandId });
    assert.deepEqual(Option.getOrThrow(yield* receipts.getProjectByCommandId(commandId)), original);
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads`, []);
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("fails with a typed error when a thread command already used the command ID", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("command:thread-first");
    const rejection = {
      commandId,
      threadId: ThreadId.make("thread:thread-first"),
      commandType: "thread.create",
      rejectedAt: now,
      error: "Refused",
    };
    const original = yield* eventSink.commitRejectedCommand(rejection);
    // The same command replayed gets its stored receipt back.
    assert.deepEqual(
      yield* eventSink.commitRejectedCommand({ ...rejection, error: "Refused again" }),
      original,
    );
    const error = yield* eventSink
      .commitRejectedProjectCommand({
        commandId,
        projectId: ProjectId.make("project:thread-first"),
        commandType: "project.create",
        rejectedAt: now,
        error: "Refused too",
      })
      .pipe(Effect.flip);
    assert.equal(error._tag, "EventSinkWriteError");
    assert.deepEqual(Option.getOrThrow(yield* receipts.getByCommandId(commandId)), original);
  }).pipe(Effect.provide(layerRosterTest)),
);

it.effect("refuses to publish events from inside a transaction that could still roll back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:nested-write");
    const live = yield* eventSink
      .stream({ eventType: "thread.created" })
      .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }));
    const write = eventSink.write({
      events: [
        testEvents.threadCreated({
          id: "event:nested-write:created",
          occurredAt: now,
          payload: makeThread(threadId, now),
        }),
      ],
    });
    const error = yield* sql.withTransaction(write).pipe(Effect.flip);
    assert.equal(error._tag, "EventSinkWriteError");
    assert.isUndefined(live.pollUnsafe());
    yield* write;
    assert.equal(Option.getOrThrow(yield* Fiber.join(live)).event.threadId, threadId);
  }).pipe(Effect.scoped, Effect.provide(layerRosterTest)),
);

// Publishes the boundary and then deletes, in the order a retention pass does.
const pruneThrough = Effect.fnUntraced(function* (throughSequence: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata (
      projection_name, schema_version, last_sequence, updated_at
    ) VALUES (${EVENT_LOG_PRUNED_THROUGH}, 2, ${throughSequence}, '2026-12-30T00:00:00.000Z')
  `;
  yield* sql`
    DELETE FROM orchestration_events
    WHERE sequence <= ${throughSequence} AND event_type <> 'thread.created'
  `;
});

const writeThreadWithMessages = Effect.fnUntraced(function* (threadId: ThreadId, count: number) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  return yield* eventSink.write({
    events: [
      testEvents.threadCreated({
        id: `event:${threadId}:created`,
        occurredAt: now,
        payload: makeThread(threadId, now),
      }),
      ...Array.from({ length: count }, (_, index) =>
        testEvents.messageUpdated({
          id: `event:${threadId}:message:${index}`,
          threadId,
          occurredAt: now,
          payload: messageFixture({
            id: MessageId.make(`message:${threadId}:${index}`),
            threadId,
            role: "assistant",
            text: `${index}`,
            createdAt: now,
          }),
        }),
      ),
    ],
  });
});

it.effect.each([false, true])(
  "a catch-up first read after retention pruned it reports the gap only on request (bounded: %s)",
  (bounded) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:pruned-tail");
      const stored = yield* writeThreadWithMessages(threadId, 4);
      const afterSequence = stored[0]!.sequence;
      const tail = eventSink.stream({ threadId, afterSequence, bounded });
      yield* pruneThrough(stored[2]!.sequence);

      const partial = yield* tail.pipe(Stream.take(2), Stream.runCollect);
      assert.deepEqual(
        Array.from(partial, ({ sequence }) => sequence),
        [stored[3]!.sequence, stored[4]!.sequence],
      );
      const error = yield* tail.pipe(
        Stream.provideService(EventStore.FailOnPrunedCatchUp, true),
        Stream.runHead,
        Effect.flip,
      );
      assert(error._tag === "EventSinkStreamError");
      assert.deepInclude(error.cause, {
        _tag: "PrunedBoundaryCrossed",
        afterSequence,
        prunedThroughSequence: stored[2]!.sequence,
      });
    }).pipe(Effect.scoped, Effect.provide(layerRosterTest)),
);

it.effect("reports retention overtaking a catch-up between two pages", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:pruned-mid-page");
    const stored = yield* writeThreadWithMessages(threadId, 300);
    const delivered: Array<number> = [];
    const error = yield* eventSink
      .stream({ threadId, afterSequence: stored[0]!.sequence, bounded: true })
      .pipe(
        Stream.provideService(EventStore.FailOnPrunedCatchUp, true),
        Stream.runForEach(({ sequence }) => {
          delivered.push(sequence);
          return delivered.length === 1 ? pruneThrough(stored[290]!.sequence) : Effect.void;
        }),
        Effect.flip,
      );
    assert(error._tag === "EventSinkStreamError");
    assert.deepInclude(error.cause, { _tag: "PrunedBoundaryCrossed" });
    // Everything read before the pass is still delivered, gapless, and nothing past the gap is.
    assert.deepEqual(
      delivered,
      stored.slice(1, 1 + delivered.length).map(({ sequence }) => sequence),
    );
    assert.isBelow(delivered.length, 290);
  }).pipe(Effect.scoped, Effect.provide(layerRosterTest)),
);

it.effect("an idle cursor at its stream's head stays live below the retention boundary", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:pruned-idle");
    const stored = yield* writeThreadWithMessages(threadId, 0);
    const other = yield* writeThreadWithMessages(ThreadId.make("thread:pruned-busy"), 3);
    yield* pruneThrough(other[2]!.sequence);
    const live = yield* eventSink
      .stream({ threadId, afterSequence: stored[0]!.sequence, bounded: true })
      .pipe(
        Stream.provideService(EventStore.FailOnPrunedCatchUp, true),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
    const now = yield* DateTime.now;
    const [next] = yield* eventSink.write({
      events: [
        testEvents.messageUpdated({
          id: "event:pruned-idle:live",
          threadId,
          occurredAt: now,
          payload: messageFixture({
            id: MessageId.make("message:pruned-idle:live"),
            threadId,
            role: "assistant",
            text: "live",
            createdAt: now,
          }),
        }),
      ],
    });
    assert.equal(Option.getOrThrow(yield* Fiber.join(live)).sequence, next!.sequence);
  }).pipe(Effect.scoped, Effect.provide(layerRosterTest)),
);

it.effect("keeps an event-type route while any subscriber is left", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const listen = eventSink
      .stream({ eventType: "thread.created" })
      .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }));
    const left = yield* listen;
    const stays = yield* listen;
    yield* Fiber.interrupt(left);
    const threadId = ThreadId.make("thread:type-route");
    yield* eventSink.write({
      events: [
        testEvents.threadCreated({
          id: "event:type-route:created",
          occurredAt: now,
          payload: makeThread(threadId, now),
        }),
      ],
    });
    assert.equal(Option.getOrThrow(yield* Fiber.join(stays)).event.threadId, threadId);
  }).pipe(Effect.scoped, Effect.provide(layerRosterTest)),
);
