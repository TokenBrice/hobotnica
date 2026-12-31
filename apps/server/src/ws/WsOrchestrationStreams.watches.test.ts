import { assert, it } from "@effect/vitest";
import { EventId, RunId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  layerTest,
  recordsAt,
  recordsThreadCreated,
} from "../orchestration-v2/ProjectionStore.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadWatchStore from "../orchestration-v2/ThreadWatchStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { subscribeOrchestrationV2Shell } from "./WsOrchestrationStreams.ts";

const services = Layer.unwrap(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const changes = yield* PubSub.unbounded<never>();
    return Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
        getShellSnapshot: (options) => projections.getShellSnapshot(options).pipe(Effect.orDie),
        listActiveShellIndex: () => projections.listActiveShellIndex().pipe(Effect.orDie),
        listActiveSubagentThreadIds: () =>
          projections.listActiveSubagentThreadIds().pipe(Effect.orDie),
        readShellSnapshot: (options) =>
          projections.readShellSnapshot(options).pipe(Effect.map(Effect.orDie), Effect.orDie),
      }),
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        subscribeChanges: PubSub.subscribe(changes),
      }),
      Layer.mock(ProjectService.ProjectService)({}),
      ProjectStore.layer,
      ThreadWatchStore.layer,
      OrchestrationEventStore.layer,
    );
  }),
).pipe(Layer.provideMerge(layerTest));

const watcher = ThreadId.make("watcher");
const target = ThreadId.make("target");
const at = "2026-01-01T00:00:00.000Z";
const watch = (watchId: string, wakeGroup?: string) => ({
  watchId,
  watcherThreadId: watcher,
  targetThreadId: target,
  targetRunId: RunId.make("run"),
  createdAt: at,
  ...(wakeGroup === undefined ? {} : { wakeGroup }),
});

const seedWatcher = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const created = recordsThreadCreated(watcher);
  yield* projections.apply(created);
  const [stored] = yield* events.appendAgentEvents({ events: [created] });
  return stored!.sequence;
});

it.effect("delivers watch changes after the initial shell without advancing the event cursor", () =>
  Effect.gen(function* () {
    const watches = yield* ThreadWatchStore.ThreadWatchStore;
    const sequence = yield* seedWatcher;
    const stream = yield* subscribeOrchestrationV2Shell({}, watches);
    // The snapshot was read, but the consumer has not pulled its first frame.
    yield* watches.create(watch("single"));
    const queue = yield* Stream.toQueue(stream, { capacity: 8 });
    const snapshot = yield* Queue.take(queue);
    assert(snapshot.kind === "snapshot");
    assert.equal(snapshot.snapshot.snapshotSequence, sequence);
    assert.notProperty(snapshot.snapshot.threads[0]!, "activeThreadWatches");

    const expectWatches = Effect.fn(function* (...ids: ReadonlyArray<string>) {
      yield* TestClock.adjust("25 millis");
      const item = yield* Queue.take(queue);
      assert(item.kind === "thread.updated");
      assert.deepEqual([item.sequence, item.location, item.thread.id], [0, "active", watcher]);
      if (ids.length === 0) assert.notProperty(item.thread, "activeThreadWatches");
      else
        assert.deepEqual(
          item.thread.activeThreadWatches?.map((watch) => watch.watchId),
          ids,
        );
    });
    yield* expectWatches("single");
    yield* watches.markSettledDelivered("single", at);
    yield* expectWatches();
    yield* watches.create(watch("a", "group"));
    yield* watches.create(watch("b", "group"));
    yield* watches.create(watch("c"));
    yield* watches.create(watch("d"));
    yield* expectWatches("a", "b", "c", "d");
    yield* watches.markGroupSettledDelivered(watcher, "group", ["a", "b"], at);
    yield* expectWatches("c", "d");
    yield* watches.cancel("c", at);
    yield* expectWatches("d");
    yield* watches.cancelByTarget(target, at);
    yield* expectWatches();

    const missing = ThreadId.make("missing");
    yield* watches.create({ ...watch("gone"), watcherThreadId: missing });
    yield* TestClock.adjust("25 millis");
    assert.deepEqual(yield* Queue.take(queue), {
      kind: "thread.removed",
      sequence: 0,
      location: "active",
      threadId: missing,
    });
  }).pipe(Effect.provide(services)),
);

const resume = (afterSequence: number) =>
  ThreadWatchStore.ThreadWatchStore.pipe(
    Effect.flatMap((watches) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }, watches),
    ),
    Stream.unwrap,
    Stream.takeUntil((item) => item.kind === "synchronized"),
    Stream.runCollect,
  );

it.effect("repairs active and cleared watches on resume at the same event sequence", () =>
  Effect.gen(function* () {
    const watches = yield* ThreadWatchStore.ThreadWatchStore;
    const afterSequence = yield* seedWatcher;
    const marker = { kind: "synchronized", throughSequence: afterSequence } as const;
    assert.deepEqual(yield* resume(afterSequence), [marker]);
    yield* watches.create(watch("pending"));
    const [active, synced] = yield* resume(afterSequence);
    assert(active?.kind === "thread.updated");
    assert.equal(active.sequence, 0);
    assert.deepEqual(active.thread.activeThreadWatches, [
      { watchId: "pending", targetThreadId: target },
    ]);
    assert.deepEqual(synced, marker);

    yield* watches.cancelByWatcher(watcher, at);
    const [cleared, resynced] = yield* resume(afterSequence);
    assert(cleared?.kind === "thread.updated");
    assert.equal(cleared.sequence, 0);
    assert.notProperty(cleared.thread, "activeThreadWatches");
    assert.deepEqual(resynced, marker);
  }).pipe(Effect.provide(services)),
);

it.effect("stops resending former watchers only after a newer event on that watcher", () =>
  Effect.gen(function* () {
    const watches = yield* ThreadWatchStore.ThreadWatchStore;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* seedWatcher;
    yield* projections.apply(recordsThreadCreated(target));
    yield* watches.create(watch("done"));
    yield* watches.cancel("done", at);
    const visit = Effect.fn(function* (threadId: ThreadId) {
      const { thread } = yield* projections.getThreadProjection(threadId);
      const event = {
        id: EventId.make(`visit:${threadId}`),
        type: "thread.visited" as const,
        threadId,
        occurredAt: recordsAt(1),
        payload: { ...thread, lastVisitedAt: recordsAt(1) },
      };
      yield* projections.apply(event);
      const [stored] = yield* events.appendAgentEvents({ events: [event] });
      return stored!.sequence;
    });
    const [refresh] = yield* resume(yield* visit(target));
    assert(refresh?.kind === "thread.updated");
    assert.equal(refresh.thread.id, watcher);
    const throughSequence = yield* visit(watcher);
    assert.deepEqual(yield* resume(throughSequence), [{ kind: "synchronized", throughSequence }]);
  }).pipe(Effect.provide(services)),
);
