import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";

class WorkerReplayError extends Schema.TaggedError<WorkerReplayError>()("WorkerReplayError", {
  expected: Schema.Int,
  received: Schema.Int,
}) {
  override get message() {
    return "Provider worker replay sequence is not contiguous.";
  }
}

export const makeWorkerReplay = Effect.fn("ProviderWorker.Replay.make")(function* (
  incarnation: string,
  sink: Pick<EventSink.EventSinkV2["Service"], "withProviderBatch">,
) {
  const sql = yield* SqlClient.SqlClient;
  const name = `provider-worker:${incarnation}`;
  const read = Effect.map(
    sql<{ readonly last_sequence: number }>`
      SELECT last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name = ${name}
    `,
    (rows) => rows[0]?.last_sequence ?? 0,
  );
  const commit = Effect.fn("ProviderWorker.Replay.commit")(function* <E, R>(
    seq: number,
    apply: Effect.Effect<void, E, R>,
  ) {
    const previous = yield* read;
    if (seq <= previous) return;
    if (seq !== previous + 1)
      return yield* new WorkerReplayError({ expected: previous + 1, received: seq });
    yield* apply;
    yield* sql`
        INSERT INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${name}, 1, ${seq}, ${DateTime.formatIso(yield* DateTime.now)})
        ON CONFLICT (projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
  }, sink.withProviderBatch);
  return {
    read,
    commitFrame: <E, E2, R, R2>(
      seq: number,
      apply: Effect.Effect<void, E, R>,
      acknowledge: Effect.Effect<void, E2, R2>,
      stopping: () => boolean,
    ) => {
      const whileRunning = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => (stopping() ? Effect.interrupt : operation));
      return commit(seq, whileRunning(apply)).pipe(Effect.andThen(whileRunning(acknowledge)));
    },
  };
});

type Event = ProviderAdapter.ProviderAdapterV2Event;
export interface FrameConsumer {
  readonly apply: (event: Event) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
  readonly committed: Effect.Effect<void>;
}
