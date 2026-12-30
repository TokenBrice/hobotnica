import {
  ServerDrainError,
  ThreadId,
  type RequestDrainAndRestartInput,
  type ServerBuildInfo,
  type ServerDrainState,
} from "@hobotnica/contracts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import * as ServerConfig from "../config.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ReleaseStore from "../cli/update/releaseStore.ts";
import { forkParked } from "../serverActivation.ts";
import { watchDirectoryReplacements } from "../watchDirectoryReplacements.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as RunExecution from "./RunExecutionService.ts";

export interface DrainStatus {
  readonly buildInfo: ServerBuildInfo;
  /** Absent only while the drain state cannot be read. */
  readonly drainState?: ServerDrainState;
}

export class DrainService extends Context.Service<
  DrainService,
  {
    readonly request: (
      input: RequestDrainAndRestartInput,
    ) => Effect.Effect<ServerDrainState, ServerDrainError>;
    readonly cancel: Effect.Effect<ServerDrainState, ServerDrainError>;
    readonly snapshot: Effect.Effect<ServerDrainState, ServerDrainError>;
    readonly buildInfo: Effect.Effect<ServerBuildInfo>;
    /**
     * The status now, then every change to it. An idle server reads nothing between a
     * subscription, a drain command and a staged release; a drain is sampled by its own check.
     */
    readonly changes: Stream.Stream<DrainStatus>;
  }
>()("hobotnica/orchestration-v2/DrainService") {}

interface DrainRow {
  readonly draining: number;
  readonly requested_at: string | null;
  readonly deadline_at: string | null;
  readonly staged_release: string | null;
  readonly reason: string | null;
}

interface UnreadableRow {
  readonly source: "runs" | "runtime_requests" | "turn_items" | "effect_outbox";
  readonly id: string;
  readonly thread_id: string;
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
  /** Drops any cached build info; run when the staged release may have changed. */
  readonly invalidateBuildInfo?: Effect.Effect<void>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const read = sql<DrainRow>`SELECT * FROM server_drain_state WHERE id = 1`.pipe(
    Effect.flatMap(([row]) =>
      row === undefined ? Effect.fail(error("Missing server drain state.")) : Effect.succeed(row),
    ),
    mapError,
  );

  // The first list is the recovery index's own WHERE, which the planner requires.
  const activeRun = (alias: string) => {
    const status = sql(`${alias}.status`);
    return sql`${status} IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND ${status} <> 'queued'`;
  };
  // Reached from live runs: a card left waiting on a finished run or a removed thread has no reader.
  const pendingSecretRequests = sql`
    FROM orchestration_v2_projection_runs AS run
      INDEXED BY orchestration_v2_projection_runs_recovery_idx
      CROSS JOIN orchestration_v2_projection_turn_items AS item
      INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
      WHERE ${activeRun("run")}
        AND item.thread_id = run.thread_id AND item.run_id = run.run_id
        AND item.type = 'secret_request' AND item.status = 'waiting'
        AND thread.deleted_at IS NULL AND thread.archived_at IS NULL`;

  // One unreadable row must not hold every other thread's restart, so it is skipped and reported.
  const reportedUnreadable = new Set<string>();
  const warnUnreadable = (rows: ReadonlyArray<UnreadableRow>) =>
    Effect.forEach(
      rows,
      ({ source, id, thread_id }) => {
        const key = `${source}:${id}`;
        if (reportedUnreadable.has(key)) return Effect.void;
        reportedUnreadable.add(key);
        return Effect.logWarning("Ignoring an unreadable row while checking the fleet drain", {
          table: `orchestration_v2_${source === "effect_outbox" ? source : `projection_${source}`}`,
          rowId: id,
          threadId: thread_id,
        });
      },
      { discard: true },
    );

  const snapshot = Effect.fn("DrainService.snapshot")(function* () {
    const { row, dbBlockers, unreadable } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* read;
          if (row.draining !== 1) return { row, dbBlockers: [], unreadable: [] };
          const quarantinedStartIds = yield* outbox.quarantinedStartIds;
          const rows = yield* sql<{
            readonly thread_id: string;
            readonly kind: ServerDrainState["blockers"][number]["kind"];
          }>`
            SELECT thread_id, 'active_run' AS kind FROM orchestration_v2_projection_runs AS run
              INDEXED BY orchestration_v2_projection_runs_recovery_idx
              WHERE ${activeRun("run")}
                -- A delegated start still awaiting admission is not admitted during a drain and
                -- survives the restart, so it never holds the drain open. Neither does a quarantined
                -- unclaimed start, which only a restart can release, nor a run whose payload or
                -- unclaimed start is unreadable: nothing can settle it during a drain.
                AND CASE WHEN json_valid(run.payload_json) THEN NOT (
                  run.status = 'starting'
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_effect_outbox AS start
                    WHERE start.thread_id = run.thread_id AND start.status = 'pending'
                      AND start.attempt_count = 0 AND start.effect_type = 'provider-turn.start'
                      AND CASE WHEN json_valid(start.payload_json) THEN
                        json_extract(start.payload_json, '$.runId') = run.run_id
                        AND (
                          json_type(run.payload_json, '$.delegatedAdmissionLimit') IS 'integer'
                          ${
                            quarantinedStartIds.length === 0
                              ? sql``
                              : sql`OR start.effect_id IN ${sql.in(quarantinedStartIds)}`
                          }
                        )
                      ELSE 1 END
                  )
                ) ELSE 0 END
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
                AND CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.responseCapability.type') IS NOT 'message'
                  ELSE 0 END
            UNION
            SELECT thread_id, 'pending_request' AS kind FROM orchestration_v2_effect_outbox
              WHERE effect_type = 'runtime-request.respond' AND status IN ('pending', 'running')
            UNION
            SELECT item.thread_id, 'pending_request' AS kind ${pendingSecretRequests}
              AND CASE WHEN json_valid(item.payload_json)
                THEN json_extract(item.payload_json, '$.secretStatus') = 'pending' ELSE 0 END
            ORDER BY thread_id, kind
          `;
          const unreadable = yield* sql<UnreadableRow>`
            SELECT 'runs' AS source, run.run_id AS id, run.thread_id
              FROM orchestration_v2_projection_runs AS run
              INDEXED BY orchestration_v2_projection_runs_recovery_idx
              WHERE ${activeRun("run")} AND NOT json_valid(run.payload_json)
            UNION ALL
            SELECT 'runtime_requests', runtime_request_id, thread_id
              FROM orchestration_v2_projection_runtime_requests
              WHERE status = 'pending' AND NOT json_valid(payload_json)
            UNION ALL
            SELECT 'turn_items', item.turn_item_id, item.thread_id ${pendingSecretRequests}
              AND NOT json_valid(item.payload_json)
            UNION ALL
            SELECT 'effect_outbox', effect_id, thread_id FROM orchestration_v2_effect_outbox
              WHERE status = 'pending' AND NOT json_valid(payload_json)
          `;
          return { row, dbBlockers: rows, unreadable };
        }),
      )
      .pipe(NodeSqliteClient.readOnly, mapError);
    yield* warnUnreadable(unreadable);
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

  const status = yield* SubscriptionRef.make(Option.none<DrainStatus>());
  // Reading and publishing under one permit keeps a slow read from overwriting a newer status.
  const publishing = yield* Semaphore.make(1);
  const publish = Effect.fnUntraced(function* (drainState: ServerDrainState | undefined) {
    const next: DrainStatus = {
      buildInfo: yield* options.buildInfo,
      ...(drainState === undefined ? {} : { drainState }),
    };
    const current = yield* SubscriptionRef.get(status);
    if (Option.isSome(current) && Equal.equals(current.value, next)) return;
    yield* SubscriptionRef.set(status, Option.some(next));
  });
  const observe = publishing.withPermit(snapshot().pipe(Effect.tap(publish)));
  const refresh = publishing.withPermit(
    snapshot().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the fleet drain state", cause).pipe(Effect.as(undefined)),
      ),
      Effect.flatMap(publish),
    ),
  );
  const changes = Stream.unwrap(
    refresh.pipe(
      Effect.as(
        SubscriptionRef.changes(status).pipe(
          Stream.filter(Option.isSome),
          Stream.map(({ value }) => value),
        ),
      ),
    ),
  );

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
    reportedUnreadable.clear();
    yield* outbox.notifyAvailable();
    return yield* observe;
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
        return yield* observe;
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
        const state = yield* observe;
        if (!state.draining || state.reason !== null) return;
        if (
          state.deadlineAt !== null &&
          Date.parse(state.deadlineAt) <= (yield* Clock.currentTimeMillis)
        ) {
          yield* sql`UPDATE server_drain_state SET reason = 'deadline' WHERE id = 1`.pipe(mapError);
          yield* observe;
          return;
        }
        if (state.blockers.length > 0) return;
        yield* sql`
        UPDATE server_drain_state SET reason = 'restart', previous_release = ${(yield* options.buildInfo).commitSha}
        WHERE id = 1
      `.pipe(mapError);
        yield* observe;
        const result = yield* Effect.result(options.restart(state.stagedRelease));
        if (result._tag === "Success") {
          // The restart job owns shutdown now. Keep admission closed until systemd stops this process.
          return yield* Effect.never;
        }
        yield* Effect.logWarning(result.failure.message);
        yield* sql`UPDATE server_drain_state SET reason = ${result.failure.message} WHERE id = 1`.pipe(
          mapError,
        );
        yield* observe;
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
      INDEXED BY orchestration_v2_projection_runs_recovery_idx
      WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND status = 'queued'
        AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.drainHeld') IS 1 ELSE 0 END
    `.pipe(NodeSqliteClient.readOnly, mapError);
    for (const { thread_id } of rows) yield* options.resumeQueuedRun(ThreadId.make(thread_id));
  });

  return {
    service: DrainService.of({
      request,
      cancel: cancel(),
      snapshot: snapshot(),
      buildInfo: options.buildInfo,
      changes,
    }),
    refresh: (options.invalidateBuildInfo ?? Effect.void).pipe(Effect.andThen(refresh)),
    tick,
    reconcileDrainHeld,
  };
});

/** The build info read, cached for a second, and the effect that drops the cache. */
export const makeBuildInfo = Effect.fn("DrainService.makeBuildInfo")(function* () {
  const running = yield* ReleaseStore.runningBuildMetadata;
  const serviceManaged = yield* ReleaseStore.assertManagedRestart().pipe(Effect.isSuccess);
  return yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      const metadata = yield* running;
      const staged = yield* ReleaseStore.stagedBuildMetadata(metadata?.artifactId);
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
      // Callers may sample this every second to notice a staged release.
    }).pipe(Effect.withTracerEnabled(false)),
    "1 second",
  );
});

const releaseWatchBackoff = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

/**
 * Emits whenever `<baseDir>/releases` or an entry in it is created, replaced or removed. A failed
 * watch is logged and rearmed, which emits again for anything staged in between.
 */
export const watchReleases = Stream.unwrap(
  Effect.gen(function* () {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const releases = path.join(baseDir, "releases");
    // `watchDirectoryReplacements` outlives a failed watch without noticing later changes, so the
    // failure ends the whole stream here. Node throws some watch errors, which arrive as defects.
    const failed = yield* Deferred.make<never, Cause.Cause<PlatformError.PlatformError>>();
    const reportFailure = <A>(watch: Stream.Stream<A, PlatformError.PlatformError>) =>
      watch.pipe(
        Stream.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.fail(failed, cause),
        ),
        Stream.catchCause(() => Stream.empty),
      );
    const watchContents = Stream.unwrap(
      Effect.gen(function* () {
        const registered = yield* Deferred.make<void>();
        return Stream.merge(
          // Anything staged before this watch was armed has no event of its own.
          Stream.fromEffect(Deferred.await(registered)),
          fs.watch(releases, { onReady: () => Deferred.doneUnsafe(registered, Exit.void) }),
          { haltStrategy: "right" },
        );
      }),
    ).pipe(
      Stream.as(undefined),
      // Until the first staged release there is no directory; the parent watch sees it appear.
      Stream.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Stream.empty,
      ),
      reportFailure,
    );
    return watchDirectoryReplacements(
      (ready) =>
        fs.watch(baseDir, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) }).pipe(
          Stream.filter((event) => path.resolve(baseDir, event.path) === releases),
          reportFailure,
        ),
      watchContents,
    ).pipe(Stream.interruptWhen(Deferred.await(failed)));
  }),
).pipe(
  Stream.tapError((cause) =>
    Effect.logWarning("Could not watch for staged releases; watching again", { cause }),
  ),
  Stream.retry(releaseWatchBackoff),
);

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
    const [buildInfo, invalidateBuildInfo] = yield* makeBuildInfo();
    const { service, tick, refresh, reconcileDrainHeld } = yield* make({
      liveProviderWork: runExecution.liveProviderWork,
      resumeQueuedRuns: engine.resumeQueuedRuns.pipe(mapError),
      resumeQueuedRun: engine.resumeQueuedRun,
      validateRelease: (sha) =>
        ReleaseStore.validateStagedRelease(sha).pipe(mapError, Effect.provideContext(context)),
      restart: (sha) =>
        Effect.tryPromise({
          try: () => import("../cli/update.ts"),
          catch: (cause) => error(cause instanceof Error ? cause.message : String(cause)),
        }).pipe(
          Effect.flatMap((update) => update.restartAfterDrain(sha).pipe(mapError)),
          Effect.provideContext(context),
        ),
      buildInfo: buildInfo.pipe(Effect.provideContext(context)),
      invalidateBuildInfo,
    });
    yield* forkParked(
      watchReleases.pipe(
        Stream.debounce("250 millis"),
        Stream.runForEach(() => refresh),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("Stopped watching for staged releases", { cause }),
        ),
        Effect.provideContext(context),
      ),
    );
    yield* forkParked(
      outbox.withDrainFence(clearRestartIntent).pipe(
        Effect.tap((cleared) => (cleared ? refresh : Effect.void)),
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
