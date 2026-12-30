import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { EVENT_LOG_PRUNED_THROUGH } from "../persistence/OrchestrationEventStore.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";

const publishBoundary = Effect.fnUntraced(function* (throughSequence: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata (
      projection_name, schema_version, last_sequence, updated_at
    ) VALUES (${EVENT_LOG_PRUNED_THROUGH}, 2, ${throughSequence}, '2026-12-30T00:00:00.000Z')
  `;
});

it.effect("refuses a page whose range the retention boundary reached while it was read", () =>
  Effect.gen(function* () {
    const { prunedThroughSequence } = yield* EventStore.EventStoreV2;
    const read = <E, R>(afterSequence: number, page: Effect.Effect<string, E, R>) =>
      EventStore.readUnprunedPage({ afterSequence, page, prunedThroughSequence });

    assert.equal(yield* prunedThroughSequence, 0);
    assert.equal(yield* read(0, Effect.succeed("unpruned")), "unpruned");

    const crossed = yield* read(4, publishBoundary(5).pipe(Effect.as("torn"))).pipe(Effect.flip);
    assert.deepInclude(crossed, {
      _tag: "PrunedBoundaryCrossed",
      afterSequence: 4,
      prunedThroughSequence: 5,
    });
    assert.equal(yield* read(5, Effect.succeed("at the boundary")), "at the boundary");
  }).pipe(
    Effect.provide(EventStoreTestkit.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory))),
  ),
);
