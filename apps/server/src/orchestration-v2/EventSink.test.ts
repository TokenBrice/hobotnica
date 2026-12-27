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
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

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
  providerThreadFixture,
  runFixture,
  threadFixture,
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
