import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, NodeId, ThreadId } from "@hobotnica/contracts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import { configTest } from "../testUtils/layers.ts";

import {
  layerDatabase,
  layerStoresProvided,
  layerEffectOutboxProvided,
  layerCommandReceiptStoreProvided,
  layerTest,
  makeThread,
  threadCreatedEvent,
} from "./FoundationPersistence.testkit.ts";

const workerStatements = vi.hoisted(
  (): Array<{ readonly readOnly: boolean; readonly sql: string }> => [],
);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    readonly #readOnly: boolean;
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      this.#readOnly = args[1]?.workerData?.readOnly === true;
    }
    override postMessage(...args: Parameters<NodeWorkerThreads.Worker["postMessage"]>) {
      const [message] = args;
      if (typeof message === "object" && message !== null && typeof message.sql === "string") {
        workerStatements.push({ readOnly: this.#readOnly, sql: message.sql });
      }
      return super.postMessage(...args);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const seedCompaction = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`WITH RECURSIVE history(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 151
  ) INSERT INTO orchestration_events (
    event_id, aggregate_kind, stream_id, stream_version, event_type,
    occurred_at, actor_kind, payload_json, metadata_json, application_event_version
  ) SELECT 'event-' || n, 'thread', 'thread', n,
    CASE WHEN n IN (1, 51, 101) THEN 'message.updated' ELSE 'thread.visited' END,
    '2026-10-17', 'server', '{"id":"message"}', '{}', 2 FROM history`;
  // A pass a day ago marked the whole log; projections cover it.
  yield* sql`INSERT INTO orchestration_v2_projection_metadata (
    projection_name, schema_version, last_sequence, updated_at
  ) VALUES
    ('event-log-prune-mark', 2, 151, '1969-12-30T00:00:00.000Z'),
    ('thread-projections', 2, 151, '1969-12-30T00:00:00.000Z')
  ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
});

it.effect("discovers on the reader worker and deletes on the writer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "fixture.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedCompaction();
      // Establish the reader before recording statements.
      yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
      workerStatements.length = 0;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const result = yield* maintenance.pruneEventStore();
      assert.equal(result.deletedEventCount, 150);
      assert.equal(result.deletedReceiptCount, 0);
      const writer = workerStatements.filter((statement) => !statement.readOnly);
      // Only the in-transaction check for rows appended during the pass reads on the writer.
      assert.deepEqual(
        writer.filter(({ sql }) => /\bSELECT\b/.test(sql) && !sql.includes("AS prompt_sequence")),
        [],
      );
      assert(workerStatements.some(({ readOnly, sql }) => readOnly && /\bSELECT\b/.test(sql)));
      assert(writer.some(({ sql }) => sql.includes("DELETE FROM orchestration_events")));
    }).pipe(
      Effect.provide(
        ProjectionMaintenance.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("paces scheduled compaction while preserving retention state and fixed scan bounds", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const clock = yield* Clock.Clock;
    yield* seedCompaction();
    const completed = yield* Deferred.make<void>();
    const pauseStarted = yield* Deferred.make<void>();
    let activeNanos = 0n;
    let eventPages = 0;
    const pauses: number[] = [];
    const compactionSpans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ProjectionMaintenance.pruneEventStore") compactionSpans.push(span);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query !== "string" || !query.includes("LIMIT")) return;
          if (query.includes("FROM orchestration_events AS event")) {
            eventPages++;
          } else if (!query.includes("FROM orchestration_command_receipts AS receipt")) return;
          // Model a page exceeding the active budget, without wall-clock sleeps.
          activeNanos += 30_000_000n;
        };
        return span;
      },
    });
    yield* Effect.gen(function* () {
      yield* DatabaseStorage.DatabaseStorage;
      yield* TestClock.adjust("1 minute");
      yield* Effect.raceFirst(Deferred.await(pauseStarted), Deferred.await(completed));
      yield* TestClock.adjust("269 millis");
      assert.equal(eventPages, 1);
      assert.deepEqual(pauses, [270]);
      assert.deepEqual(
        compactionSpans.map((span) => span.status._tag),
        ["Started"],
      );
      // Foreground commits must not extend the compactor's initial scan bounds.
      yield* sql`INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES ('after-start', 'thread', 'thread', 152, 'thread.visited', '2026-10-17', 'server', '{}', '{}', 2)`;
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(completed);
    }).pipe(
      Effect.provide(
        DatabaseStorage.layer.pipe(
          Layer.provide(configTest("compaction-")),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.withTracer(tracer),
      Effect.provideService(Clock.Clock, {
        ...clock,
        monotonicTimeNanos: Effect.sync(() => activeNanos),
        sleep: (duration) => {
          const millis = Duration.toMillis(duration);
          if (millis < 60_000) {
            pauses.push(millis);
            Deferred.doneUnsafe(pauseStarted, Effect.void);
          } else if (millis === 30 * 60_000) {
            Deferred.doneUnsafe(completed, Effect.void);
          }
          return clock.sleep(duration);
        },
      }),
    );
    assert.deepEqual(pauses, Array(4).fill(270));
    assert.deepEqual(
      compactionSpans.map((span) => span.status._tag),
      ["Ended"],
    );
    // 151 stopped being the stream head when 152 committed mid-pass; 152 is past the bound.
    assert.deepEqual(yield* sql`SELECT sequence FROM orchestration_events ORDER BY sequence`, [
      { sequence: 152 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each(["direct", "provider-batch", "cancel-provider-batch"] as const)(
  "publishes live events in commit order across concurrent writers with %s",
  (mode) =>
    Effect.gen(function* () {
      const firstCommitted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const layerPausingOutbox = Layer.effect(
        EffectOutbox.EffectOutboxV2,
        Effect.gen(function* () {
          const delegate = yield* EffectOutbox.EffectOutboxV2;
          return EffectOutbox.EffectOutboxV2.of({
            ...delegate,
            notifyAvailable: (count) =>
              Deferred.succeed(firstCommitted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
                Effect.andThen(delegate.notifyAvailable(count)),
              ),
          });
        }),
      ).pipe(Layer.provide(layerEffectOutboxProvided));
      const layerEventSink = EventSink.layerFromStores.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerStoresProvided,
            layerPausingOutbox,
            layerCommandReceiptStoreProvided,
            ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
            TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
            ThreadViewers.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const first = makeThread(ThreadId.make("thread:foundation-publish-order:first"), now);
        const second = makeThread(ThreadId.make("thread:foundation-publish-order:second"), now);
        const published = yield* eventSink
          .stream({ afterSequence: yield* eventSink.latestSequence() })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));

        const firstWrite = yield* eventSink
          .writeWithEffects({
            events: [
              threadCreatedEvent({
                id: "event:foundation-publish-order:first",
                thread: first,
                now,
              }),
            ],
            effects: [
              {
                id: "effect:foundation-publish-order:first",
                commandId: CommandId.make("command:foundation-publish-order:first"),
                threadId: first.id,
                request: { type: "preview.cleanup" },
              },
            ],
          })
          .pipe(
            (write) => (mode === "direct" ? write : eventSink.withProviderBatch(write)),
            Effect.forkScoped,
          );
        yield* Deferred.await(firstCommitted);
        const secondWrite = yield* eventSink
          .write({
            events: [
              threadCreatedEvent({
                id: "event:foundation-publish-order:second",
                thread: second,
                now,
              }),
            ],
          })
          .pipe(
            Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
            Effect.forkScoped,
          );
        yield* Effect.yieldNow;
        const interrupted =
          mode === "cancel-provider-batch"
            ? yield* Fiber.interrupt(firstWrite).pipe(Effect.forkScoped({ startImmediately: true }))
            : undefined;
        yield* Deferred.succeed(releaseFirst, undefined);
        if (interrupted !== undefined) yield* Fiber.join(interrupted);
        else yield* Fiber.join(firstWrite);
        yield* Fiber.join(secondWrite);

        const sequences = Array.from(yield* Fiber.join(published), (stored) => stored.sequence);
        assert.deepEqual(
          sequences,
          [...sequences].sort((left, right) => left - right),
        );
      }).pipe(Effect.provide(layerEventSink));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("allows writes while compaction waits for the reader to discover obsolete events", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "compaction-reader-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    const maintenanceLayer = ProjectionMaintenance.layer.pipe(Layer.provideMerge(database));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES
          ('pending', 'thread', 'thread', 1, 'thread.created', ${now}, 'user', '{}', '{}', 2),
          ('obsolete', 'thread', 'thread', 2, 'thread.visited', ${now}, 'server', '{}', '{}', 2)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES
          ('event-log-prune-mark', 2, 2, '1969-12-30T00:00:00.000Z'),
          ('thread-projections', 2, 2, '1969-12-30T00:00:00.000Z')
        ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence
      `;
      yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;
      const readerHeld = yield* Deferred.make<void>();
      const releaseReader = yield* Deferred.make<void>();
      const discoveryStarted = yield* Deferred.make<Tracer.Span>();
      const observeDiscovery: Statement.Transformer = (statement, _sql, _fiber, span) => {
        const [query] = statement.compile();
        return /^\s*SELECT\s+event\.sequence/.test(query)
          ? Deferred.succeed(discoveryStarted, span).pipe(
              Effect.andThen(Deferred.await(readerHeld)),
              Effect.as(statement),
            )
          : Effect.succeed(statement);
      };
      const compacted = yield* Deferred.make<void>();
      const compaction = yield* maintenance.pruneEventStore().pipe(
        Effect.provideService(Statement.CurrentTransformer, observeDiscovery),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        Effect.tap(() => Deferred.succeed(compacted, undefined)),
        Effect.forkChild,
      );
      const discoverySpan = yield* Deferred.await(discoveryStarted);
      // Let the initial bounds read finish before holding the reader for this page.
      const reader = yield* sql
        .withTransaction(
          Deferred.succeed(readerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseReader)),
          ),
        )
        .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
      yield* Deferred.await(readerHeld);
      yield* sql`INSERT INTO concurrent_writes VALUES ('committed')`;
      assert.isFalse(yield* Deferred.isDone(compacted));
      assert.deepEqual(yield* sql`SELECT value FROM concurrent_writes`, [{ value: "committed" }]);
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'after-bound', 'thread', 'thread', 3, 'thread.visited',
          ${now}, 'server', '{}', '{}', 2
        )
      `;
      yield* Deferred.succeed(releaseReader, undefined);
      yield* Fiber.join(reader);
      const result = yield* Fiber.join(compaction);
      assert.equal(discoverySpan.attributes.get("db.connection"), "reader");
      assert.equal(result.deletedEventCount, 1);
      assert.equal(result.deletedReceiptCount, 0);
      const retained =
        yield* sql`SELECT event_id AS id FROM orchestration_events ORDER BY sequence`;
      assert.deepEqual(retained, [{ id: "pending" }, { id: "after-bound" }]);
    }).pipe(Effect.provide(maintenanceLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("routes projection node lookups to the reader connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "projection-reader-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    const projectionLayer = ProjectionStore.layer.pipe(Layer.provideMerge(database));
    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const nodeId = NodeId.make("node:reader-routing");
      const node = {
        id: nodeId,
        threadId: ThreadId.make("thread:reader-routing"),
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "subagent" as const,
        status: "running" as const,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const spans: Array<Tracer.Span> = [];
      const observe: Statement.Transformer = (statement, _sql, _fiber, span) => {
        const [query] = statement.compile();
        if (/orchestration_v2_projection_nodes WHERE node_id/.test(query)) {
          spans.push(span);
        }
        return Effect.succeed(statement);
      };
      yield* Effect.gen(function* () {
        assert.isFalse(yield* projections.isNodeStored(node));
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      );
      assert.equal(spans.length, 1);
      assert.isTrue(
        spans.every((span) => span.attributes.get("db.connection") === "reader"),
        JSON.stringify(spans.map((span) => span.attributes.get("db.connection"))),
      );
    }).pipe(Effect.provide(projectionLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("loads a shell snapshot while the writer connection is occupied", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "shell-reader-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    const projectionLayer = ProjectionStore.layer.pipe(Layer.provideMerge(database));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const snapshot = yield* projections.getShellSnapshot();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      assert.deepEqual(snapshot.threads, []);
    }).pipe(Effect.provide(projectionLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["cancel transaction", "fail transaction", "cancel publication"] as const)(
  "preserves event consistency and allows later writes after %s",
  (scenario) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const committed = scenario === "cancel publication";
      const pause = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const layerPausingOutbox = Layer.effect(
        EffectOutbox.EffectOutboxV2,
        Effect.gen(function* () {
          const delegate = yield* EffectOutbox.EffectOutboxV2;
          return EffectOutbox.EffectOutboxV2.of({
            ...delegate,
            enqueue: (effects) =>
              delegate
                .enqueue(effects)
                .pipe(
                  Effect.andThen(!committed && effects.length > 0 ? pause : Effect.void),
                  Effect.andThen(
                    scenario === "fail transaction" && effects.length > 0
                      ? Effect.die("Injected transaction failure")
                      : Effect.void,
                  ),
                ),
            notifyAvailable: (count) =>
              (committed ? pause : Effect.void).pipe(
                Effect.andThen(delegate.notifyAvailable(count)),
              ),
          });
        }),
      ).pipe(Layer.provide(layerEffectOutboxProvided));
      const layerEventSink = EventSink.layerFromStores.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerStoresProvided,
            layerPausingOutbox,
            layerCommandReceiptStoreProvided,
            ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
            TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
            ThreadViewers.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const first = makeThread(ThreadId.make("thread:interrupted-publish:first"), now);
        const marker = makeThread(ThreadId.make("thread:interrupted-publish:marker"), now);
        const published = yield* eventSink
          .stream({ afterSequence: yield* eventSink.latestSequence() })
          .pipe(
            Stream.takeUntil((stored) => stored.event.threadId === marker.id),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );
        const writer = yield* eventSink
          .writeWithEffects({
            events: [
              threadCreatedEvent({ id: "event:interrupted-publish:first", thread: first, now }),
            ],
            effects: [
              {
                id: "effect:interrupted-publish:first",
                commandId: CommandId.make("command:interrupted-publish:first"),
                threadId: first.id,
                request: { type: "preview.cleanup" },
              },
            ],
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(paused);
        if (scenario !== "fail transaction") writer.interruptUnsafe();
        if (scenario !== "cancel transaction") yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.await(writer))._tag, "Failure");
        assert.equal(
          (yield* projections.getThreadShell(first.id))?.id ?? null,
          committed ? first.id : null,
        );
        assert.equal(
          Option.isSome(yield* outbox.get("effect:interrupted-publish:first")),
          committed,
        );
        yield* eventSink.write({
          events: [
            threadCreatedEvent({ id: "event:interrupted-publish:marker", thread: marker, now }),
          ],
        });
        assert.deepEqual(
          Array.from(yield* Fiber.join(published), (stored) => stored.event.threadId),
          committed ? [first.id, marker.id] : [marker.id],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerEventSink, layerStoresProvided, layerEffectOutboxProvided),
        ),
      );
    }).pipe(Effect.provide(layerDatabase)),
);
