import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ThreadWatchStore from "./ThreadWatchStore.ts";

const layerTest = ThreadWatchStore.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory));

const t0 = "2026-01-01T00:00:00.000Z";
const t1 = "2026-01-01T00:01:00.000Z";
const t2 = "2026-01-01T00:02:00.000Z";
const watcher = ThreadId.make("watcher");
const otherWatcher = ThreadId.make("other-watcher");
const target = ThreadId.make("target");
const otherTarget = ThreadId.make("other-target");

const watch = (
  watchId: string,
  overrides: Partial<ThreadWatchStore.CreateThreadWatchInput> = {},
): ThreadWatchStore.CreateThreadWatchInput => ({
  watchId,
  watcherThreadId: watcher,
  targetThreadId: target,
  targetRunId: RunId.make("run"),
  createdAt: t0,
  ...overrides,
});

const ids = (rows: ReadonlyArray<ThreadWatchStore.ThreadWatchRow>) =>
  rows.map((row) => row.watchId);

const stateOf = (watchId: string) =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    const row = Option.getOrThrow(yield* store.getById(watchId));
    return [row.state, row.updatedAt];
  });

it.effect("invalidates each affected watcher once per change to active membership", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    const changes = yield* store.subscribeChanges;
    const drain = PubSub.takeUpTo(changes, 100);
    for (const id of ["a", "b", "c", "d", "e", "f", "g"]) {
      yield* store.create(watch(id, { wakeGroup: "group" }));
    }
    assert.deepEqual(yield* drain, Array(7).fill(watcher));
    yield* store.create(watch("a"));
    yield* store.recordNotifiedBlocker("a", "question", t1);
    assert.deepEqual(yield* drain, []);

    yield* store.markSettledDelivered("a", t1);
    yield* store.markSettledDelivered("a", t2);
    yield* store.create(watch("a"));
    assert.deepEqual(yield* drain, [watcher]);
    yield* store.markGroupSettledDelivered(watcher, "group", ["b", "c"], t1);
    assert.deepEqual(yield* drain, [watcher]);
    yield* store.markManyDelivered(["d", "e"], t1);
    assert.deepEqual(yield* drain, [watcher]);
    yield* store.cancel("f", t1);
    yield* store.cancel("f", t2);
    assert.deepEqual(yield* drain, [watcher]);

    yield* store.create(watch("h", { watcherThreadId: otherWatcher }));
    yield* store.create(watch("i", { watcherThreadId: otherWatcher }));
    yield* store.create(watch("j", { watcherThreadId: otherWatcher, targetThreadId: otherTarget }));
    assert.deepEqual(yield* drain, [otherWatcher, otherWatcher, otherWatcher]);
    yield* store.cancelByTarget(target, t1);
    assert.sameMembers(yield* drain, [watcher, otherWatcher]);
    yield* store.cancelByWatcher(otherWatcher, t2);
    yield* store.cancelByTarget(target, t2);
    assert.deepEqual(yield* drain, [otherWatcher]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("creates a watch once and returns the stored row for a repeated id", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    const created = yield* store.create(watch("a"));
    assert.deepEqual(created, {
      watchId: "a",
      watcherThreadId: watcher,
      targetThreadId: target,
      targetRunId: RunId.make("run"),
      wakeGroup: null,
      notifyOnBlocked: true,
      notifiedBlockerIds: [],
      state: "active",
      createdAt: t0,
      updatedAt: t0,
    });
    const quiet = yield* store.create(watch("b", { wakeGroup: "group", notifyOnBlocked: false }));
    assert.deepEqual([quiet.wakeGroup, quiet.notifyOnBlocked], ["group", false]);

    assert.isTrue(yield* store.markSettledDelivered("a", t1));
    const repeated = yield* store.create(
      watch("a", { targetThreadId: otherTarget, notifyOnBlocked: false, createdAt: t2 }),
    );
    assert.deepEqual(repeated, { ...created, state: "settled_delivered", updatedAt: t1 });
    assert.deepEqual(yield* store.getById("a"), Option.some(repeated));
    assert.deepEqual(yield* store.getById("missing"), Option.none());
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists watches by target, watcher and group, and counts each watcher's active ones", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    yield* store.create(watch("late", { wakeGroup: "group", createdAt: t1 }));
    yield* store.create(watch("early", { wakeGroup: "group", targetThreadId: otherTarget }));
    yield* store.create(watch("foreign", { wakeGroup: "group", watcherThreadId: otherWatcher }));
    yield* store.create(watch("ungrouped", { createdAt: t2 }));
    yield* store.create(watch("cancelled", { wakeGroup: "group", createdAt: t2 }));
    yield* store.cancel("cancelled", t2);

    assert.deepEqual(ids(yield* store.listActive()), ["early", "foreign", "late", "ungrouped"]);
    assert.deepEqual(ids(yield* store.listActiveByTarget(target)), [
      "foreign",
      "late",
      "ungrouped",
    ]);
    assert.deepEqual(ids(yield* store.listActiveByWatcher(watcher)), [
      "early",
      "late",
      "ungrouped",
    ]);
    assert.deepEqual(ids(yield* store.listByWatcherGroup(watcher, "group")), [
      "early",
      "late",
      "cancelled",
    ]);
    assert.deepEqual(ids(yield* store.listByWatcher(watcher)), [
      "early",
      "late",
      "cancelled",
      "ungrouped",
    ]);
    assert.deepEqual(
      yield* store.countActiveByWatchers([watcher, otherWatcher, target]),
      new Map([
        [watcher, 3],
        [otherWatcher, 1],
      ]),
    );
    assert.deepEqual(yield* store.countActiveByWatchers([]), new Map());
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records each blocker once, and only while the watch is active", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    yield* store.create(watch("a"));
    const racing = yield* Effect.all(
      [store.recordNotifiedBlocker("a", "one", t1), store.recordNotifiedBlocker("a", "one", t1)],
      { concurrency: "unbounded" },
    );
    assert.sameMembers(racing, [true, false]);
    // A quoted id must stay one JSON string.
    assert.isTrue(yield* store.recordNotifiedBlocker("a", 'two"]', t1));
    assert.isFalse(yield* store.recordNotifiedBlocker("a", 'two"]', t2));
    assert.isFalse(yield* store.recordNotifiedBlocker("missing", "one", t2));
    yield* store.markSettledDelivered("a", t1);
    assert.isFalse(yield* store.recordNotifiedBlocker("a", "three", t2));

    const row = Option.getOrThrow(yield* store.getById("a"));
    assert.deepEqual(row.notifiedBlockerIds, ["one", 'two"]']);
    assert.equal(row.updatedAt, t1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves the active state once, whichever transition comes first", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    yield* store.create(watch("settled"));
    yield* store.create(watch("cancelled"));

    assert.isTrue(yield* store.markSettledDelivered("settled", t1));
    assert.isFalse(yield* store.markSettledDelivered("settled", t2));
    assert.isFalse(yield* store.cancel("settled", t2));
    assert.isTrue(yield* store.cancel("cancelled", t1));
    assert.isFalse(yield* store.cancel("cancelled", t2));
    assert.isFalse(yield* store.markSettledDelivered("cancelled", t2));
    assert.isFalse(yield* store.markSettledDelivered("missing", t2));

    assert.deepEqual(yield* stateOf("settled"), ["settled_delivered", t1]);
    assert.deepEqual(yield* stateOf("cancelled"), ["cancelled", t1]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settles only the given active members of the watcher's group", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    const wakeGroup = "group";
    for (const id of ["a", "b", "cancelled", "unlisted"]) {
      yield* store.create(watch(id, { wakeGroup }));
    }
    yield* store.create(watch("other-group", { wakeGroup: "other" }));
    yield* store.create(watch("foreign", { wakeGroup, watcherThreadId: otherWatcher }));
    yield* store.cancel("cancelled", t1);

    assert.equal(yield* store.markGroupSettledDelivered(watcher, wakeGroup, [], t2), 0);
    const members = ["a", "b", "cancelled", "other-group", "foreign"];
    assert.equal(yield* store.markGroupSettledDelivered(watcher, wakeGroup, members, t2), 2);
    assert.equal(yield* store.markGroupSettledDelivered(watcher, wakeGroup, members, t2), 0);

    assert.deepEqual(yield* stateOf("a"), ["settled_delivered", t2]);
    assert.deepEqual(yield* stateOf("b"), ["settled_delivered", t2]);
    assert.deepEqual(yield* stateOf("cancelled"), ["cancelled", t1]);
    assert.deepEqual(ids(yield* store.listActive()), ["foreign", "other-group", "unlisted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settles every given active watch in one step, and none when the write fails", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    const sql = yield* SqlClient.SqlClient;
    for (const id of ["a", "b", "c", "cancelled", "unlisted"]) yield* store.create(watch(id));
    yield* store.cancel("cancelled", t1);
    const given = ["a", "b", "c", "cancelled", "missing"];

    yield* sql`CREATE TRIGGER fail_last BEFORE UPDATE ON orchestration_v2_thread_watches
      WHEN NEW.watch_id = 'c' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    const failure = yield* Effect.flip(store.markManyDelivered(given, t1));
    assert.equal(failure.operation, "markManyDelivered");
    assert.deepEqual(ids(yield* store.listActive()), ["a", "b", "c", "unlisted"]);
    yield* sql`DROP TRIGGER fail_last`;

    assert.equal(yield* store.markManyDelivered([], t1), 0);
    // A watch that already left `active` keeps its first delivery.
    assert.equal(yield* store.markManyDelivered(["a"], t1), 1);
    assert.equal(yield* store.markManyDelivered(given, t2), 2);
    assert.equal(yield* store.markManyDelivered(given, t2), 0);
    assert.deepEqual(yield* stateOf("a"), ["settled_delivered", t1]);
    assert.deepEqual(yield* stateOf("b"), ["settled_delivered", t2]);
    assert.deepEqual(yield* stateOf("c"), ["settled_delivered", t2]);
    assert.deepEqual(yield* stateOf("cancelled"), ["cancelled", t1]);
    assert.deepEqual(ids(yield* store.listActive()), ["unlisted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancels a thread's active watches from either side", () =>
  Effect.gen(function* () {
    const store = yield* ThreadWatchStore.ThreadWatchStore;
    yield* store.create(watch("settled"));
    yield* store.markSettledDelivered("settled", t1);
    yield* store.create(watch("a"));
    yield* store.create(watch("b", { targetThreadId: otherTarget }));
    yield* store.create(watch("c", { watcherThreadId: otherWatcher }));
    yield* store.create(watch("d", { watcherThreadId: otherWatcher, targetThreadId: otherTarget }));

    assert.equal(yield* store.cancelByWatcher(watcher, t2), 2);
    assert.deepEqual(ids(yield* store.listActive()), ["c", "d"]);
    assert.equal(yield* store.cancelByTarget(target, t2), 1);
    assert.deepEqual(ids(yield* store.listActive()), ["d"]);
    assert.equal(yield* store.cancelByTarget(target, t2), 0);
    assert.deepEqual(yield* stateOf("settled"), ["settled_delivered", t1]);
    assert.deepEqual(yield* stateOf("a"), ["cancelled", t2]);
  }).pipe(Effect.provide(layerTest)),
);
