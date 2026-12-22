import {
  ServerDrainError,
  ThreadId,
  type RequestDrainAndRestartInput,
  type ServerBuildInfo,
  type ServerDrainState,
} from "@hobotnica/contracts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as ServerConfig from "../config.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ReleaseUpdate from "../cli/update.ts";
import { forkParked } from "../serverActivation.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as RunExecution from "./RunExecutionService.ts";

export class DrainService extends Context.Service<
  DrainService,
  {
    readonly request: (
      input: RequestDrainAndRestartInput,
    ) => Effect.Effect<ServerDrainState, ServerDrainError>;
    readonly cancel: Effect.Effect<ServerDrainState, ServerDrainError>;
    readonly snapshot: Effect.Effect<ServerDrainState, ServerDrainError>;
    readonly buildInfo: Effect.Effect<ServerBuildInfo>;
  }
>()("hobotnica/orchestration-v2/DrainService") {}

interface DrainRow {
  readonly draining: number;
  readonly requested_at: string | null;
  readonly deadline_at: string | null;
  readonly staged_release: string | null;
  readonly reason: string | null;
}

const error = (message: string) => new ServerDrainError({ message });
const mapError = Effect.mapError((cause: { readonly message: string }) => error(cause.message));

const clearRestartIntent = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    UPDATE server_drain_state
    SET draining = 0, requested_at = NULL, deadline_at = NULL,
        staged_release = NULL, previous_release = NULL, reason = NULL
    WHERE id = 1 AND reason = 'restart'
    RETURNING id
  `;
  return rows.length > 0;
});

export const make = Effect.fn("DrainService.make")(function* (options: {
  readonly liveProviderWork: RunExecution.RunExecutionServiceV2Shape["liveProviderWork"];
  readonly resumeQueuedRuns: Effect.Effect<unknown, ServerDrainError>;
  readonly resumeQueuedRun: (threadId: ThreadId) => Effect.Effect<unknown>;
  readonly validateRelease: (sha: string) => Effect.Effect<void, ServerDrainError>;
  readonly restart: (sha: string | null) => Effect.Effect<void, ServerDrainError>;
  readonly buildInfo: Effect.Effect<ServerBuildInfo>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const read = sql<DrainRow>`SELECT * FROM server_drain_state WHERE id = 1`.pipe(
    Effect.flatMap(([row]) =>
      row === undefined ? Effect.fail(error("Missing server drain state.")) : Effect.succeed(row),
    ),
    mapError,
  );

  const snapshot = Effect.fn("DrainService.snapshot")(function* () {
    const { row, dbBlockers } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* read;
          if (row.draining !== 1) return { row, dbBlockers: [] };
          const rows = yield* sql<{
            readonly thread_id: string;
            readonly kind: ServerDrainState["blockers"][number]["kind"];
          }>`
            SELECT thread_id, 'active_run' AS kind FROM orchestration_v2_projection_runs AS run
              WHERE status IN ('preparing', 'starting', 'running', 'waiting')
                -- A delegated start still awaiting admission is not admitted during a drain and
                -- survives the restart, so it never holds the drain open.
                AND NOT (
                  run.status = 'starting'
                  AND json_type(run.payload_json, '$.delegatedAdmissionLimit') IS 'integer'
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_effect_outbox AS start
                    WHERE start.thread_id = run.thread_id AND start.status = 'pending'
                      AND start.attempt_count = 0 AND start.effect_type = 'provider-turn.start'
                      AND json_extract(start.payload_json, '$.runId') = run.run_id
                  )
                )
            UNION
            SELECT thread_id, 'active_run' AS kind FROM orchestration_v2_effect_outbox
              WHERE effect_type IN ('run.finalize', 'run.finalize.recheck') AND status IN ('pending', 'running')
            UNION
            SELECT thread_id, 'leased_start' AS kind FROM orchestration_v2_effect_outbox
              WHERE effect_type IN ('provider-turn.start', 'provider-turn.restart',
                'provider-runtime.continue', 'wave.member.launch', 'wave.member.prepare',
                'provider-turn.steer', 'run.workspace.prepare')
                AND status = 'running'
            UNION
            SELECT thread_id, 'pending_request' AS kind FROM orchestration_v2_projection_runtime_requests
              WHERE status = 'pending'
                AND json_extract(payload_json, '$.responseCapability.type') IS NOT 'message'
            UNION
            SELECT thread_id, 'pending_request' AS kind FROM orchestration_v2_effect_outbox
              WHERE effect_type = 'runtime-request.respond' AND status IN ('pending', 'running')
            UNION
            SELECT thread_id, 'pending_request' AS kind FROM orchestration_v2_projection_turn_items
              WHERE type = 'secret_request' AND status = 'waiting'
                AND json_extract(payload_json, '$.secretStatus') = 'pending'
            ORDER BY thread_id, kind
          `;
          return { row, dbBlockers: rows };
        }),
      )
      .pipe(NodeSqliteClient.readOnly, mapError);
    const blockers: Array<ServerDrainState["blockers"][number]> = dbBlockers.map(
      ({ thread_id, kind }) => ({ threadId: ThreadId.make(thread_id), kind }),
    );
    if (row.draining === 1) {
      for (const threadId of yield* options.liveProviderWork) {
        blockers.push({ threadId, kind: "background_command" });
      }
    }
    return {
      draining: row.draining === 1,
      requestedAt: row.requested_at,
      deadlineAt: row.deadline_at,
      stagedRelease: row.staged_release,
      activeCount: new Set(blockers.map(({ threadId }) => threadId)).size,
      blockers,
      reason: row.reason,
    } satisfies ServerDrainState;
  });

  const request = Effect.fn("DrainService.request")(function* (input: RequestDrainAndRestartInput) {
    if (input.stagedRelease !== undefined) yield* options.validateRelease(input.stagedRelease);
    const now = yield* DateTime.now;
    const requestedAt = DateTime.formatIso(now);
    const deadline = DateTime.make(DateTime.toEpochMillis(now) + (input.deadlineMs ?? 300_000));
    if (Option.isNone(deadline))
      return yield* error("Drain deadline is outside the supported date range.");
    const deadlineAt = DateTime.formatIso(deadline.value);
    yield* sql`
      UPDATE server_drain_state
      SET draining = 1, requested_at = ${requestedAt}, deadline_at = ${deadlineAt},
          staged_release = ${input.stagedRelease ?? null}, previous_release = NULL, reason = NULL
      WHERE id = 1
    `.pipe(mapError);
    yield* outbox.notifyAvailable();
    return yield* snapshot();
  }, outbox.withDrainFence);

  const cancel = Effect.fn("DrainService.cancel")(function* () {
    const state = yield* outbox.withDrainFence(
      Effect.gen(function* () {
        yield* sql`
        UPDATE server_drain_state
        SET draining = 0, requested_at = NULL, deadline_at = NULL,
            staged_release = NULL, previous_release = NULL, reason = NULL
        WHERE id = 1
      `.pipe(mapError);
        yield* outbox.notifyAvailable();
        return yield* snapshot();
      }),
    );
    yield* options.resumeQueuedRuns.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume held messages after cancelling the drain", cause),
      ),
    );
    return state;
  });

  const checkDrain = Effect.fn("DrainService.tick")(function* () {
    return yield* outbox.withDrainFence(
      Effect.gen(function* () {
        const state = yield* snapshot();
        if (!state.draining || state.reason !== null) return;
        if (
          state.deadlineAt !== null &&
          Date.parse(state.deadlineAt) <= (yield* Clock.currentTimeMillis)
        ) {
          yield* sql`UPDATE server_drain_state SET reason = 'deadline' WHERE id = 1`.pipe(mapError);
          return;
        }
        if (state.blockers.length > 0) return;
        yield* sql`
        UPDATE server_drain_state SET reason = 'restart', previous_release = ${(yield* options.buildInfo).commitSha}
        WHERE id = 1
      `.pipe(mapError);
        const result = yield* Effect.result(options.restart(state.stagedRelease));
        if (result._tag === "Success") {
          // The restart job owns shutdown now. Keep admission closed until systemd stops this process.
          return yield* Effect.never;
        }
        yield* Effect.logWarning(result.failure.message);
        yield* sql`UPDATE server_drain_state SET reason = ${result.failure.message} WHERE id = 1`.pipe(
          mapError,
        );
      }),
    );
  });

  // Runs twice a second for the life of the server: only a tick that finds a drain is traced.
  const tick = Effect.fnUntraced(function* () {
    const draining = yield* outbox.draining.pipe(mapError, Effect.withTracerEnabled(false));
    if (draining) yield* checkDrain();
  });

  const reconcileDrainHeld = Effect.fn("DrainService.reconcileDrainHeld")(function* () {
    if (yield* outbox.draining.pipe(mapError)) return;
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
      WHERE status = 'queued' AND json_extract(payload_json, '$.drainHeld') IS 1
    `.pipe(NodeSqliteClient.readOnly, mapError);
    for (const { thread_id } of rows) yield* options.resumeQueuedRun(ThreadId.make(thread_id));
  });

  return {
    service: DrainService.of({
      request,
      cancel: cancel(),
      snapshot: snapshot(),
      buildInfo: options.buildInfo,
    }),
    tick,
    reconcileDrainHeld,
  };
});

export const makeBuildInfo = Effect.fn("DrainService.makeBuildInfo")(function* () {
  const running = yield* ReleaseUpdate.runningBuildMetadata;
  const serviceManaged = yield* ReleaseUpdate.assertManagedRestart().pipe(Effect.isSuccess);
  return yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const metadata = yield* running;
      const staged = yield* ReleaseUpdate.stagedBuildMetadata(metadata?.artifactId);
      return {
        commitSha: metadata?.commitSha ?? "unknown",
        artifactId: metadata?.artifactId ?? "unknown",
        ...(staged === undefined
          ? {}
          : {
              stagedCommitSha: staged.commitSha,
              stagedArtifactId: staged.artifactId,
            }),
        serviceManaged,
      } satisfies ServerBuildInfo;
      // The server polls this every second to notice a staged release.
    }).pipe(Effect.withTracerEnabled(false)),
    "1 second",
  );
});

export const layer = Layer.effect(
  DrainService,
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const runExecution = yield* RunExecution.RunExecutionServiceV2;
    const context = yield* Effect.context<
      | ServerConfig.ServerConfig
      | FileSystem.FileSystem
      | Path.Path
      | ChildProcessSpawner.ChildProcessSpawner
    >();
    const { service, tick, reconcileDrainHeld } = yield* make({
      liveProviderWork: runExecution.liveProviderWork,
      resumeQueuedRuns: engine.resumeQueuedRuns.pipe(mapError),
      resumeQueuedRun: engine.resumeQueuedRun,
      validateRelease: (sha) =>
        ReleaseUpdate.validateStagedRelease(sha).pipe(mapError, Effect.provideContext(context)),
      restart: (sha) =>
        ReleaseUpdate.restartAfterDrain(sha).pipe(mapError, Effect.provideContext(context)),
      buildInfo: (yield* makeBuildInfo()).pipe(Effect.provideContext(context)),
    });
    yield* forkParked(
      outbox.withDrainFence(clearRestartIntent).pipe(
        Effect.flatMap((cleared) =>
          cleared
            ? outbox
                .notifyAvailable()
                .pipe(Effect.andThen(engine.resumeQueuedRuns), mapError, Effect.asVoid)
            : reconcileDrainHeld(),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not resume queued messages after a managed restart", cause),
        ),
      ),
    );
    yield* forkParked(
      tick().pipe(
        Effect.catch((cause) => Effect.logWarning("Could not check fleet drain", cause)),
        Effect.andThen(Effect.sleep("500 millis")),
        Effect.forever,
      ),
    );
    return service;
  }),
);
