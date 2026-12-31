import { ProjectId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { ACTIVE_RUN_STATUSES } from "../CommandPolicy.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import { shellSnapshotReadError } from "./shellQueries.ts";
import type { ChiefOfStaffLookup, ProjectionStoreV2Shape } from "./types.ts";

/** A launched thread whose first run is still queued already takes up its launcher's capacity. */
const LAUNCHED_RUN_STATUSES = ["queued", ...ACTIVE_RUN_STATUSES];

/**
 * The active Chief of Staff threads. The WHERE terms repeat migration 020's partial index. Forcing
 * the index keeps damaged payloads out of json_extract, which fails the whole read on malformed JSON.
 */
export const ACTIVE_CHIEF_OF_STAFF_THREADS_SQL = `
    orchestration_v2_projection_threads INDEXED BY orchestration_v2_threads_cos_scope_idx
    WHERE deleted_at IS NULL AND json_valid(payload_json)
      AND json_extract(payload_json, '$.chiefOfStaffScope') IS NOT NULL
      AND archived_at IS NULL`;

/** Lookups of Chief of Staff threads and of the threads an agent launched. */
export const makeChiefOfStaffReads = ({
  controlReadError,
  sql,
}: ProjectionServices & Pick<ProjectionReads, "controlReadError">) => {
  const chiefOfStaffThreads = sql.literal(ACTIVE_CHIEF_OF_STAFF_THREADS_SQL);

  const selectHolders = (input: ChiefOfStaffLookup) => sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM ${chiefOfStaffThreads}
      AND json_extract(payload_json, '$.chiefOfStaffScope') = ${input.scope}${
        input.scope === "global" ? sql`` : sql` AND project_id = ${input.projectId}`
      }
    ORDER BY created_at ASC, thread_id ASC
  `;

  const findChiefOfStaffThreadId: ProjectionStoreV2Shape["findChiefOfStaffThreadId"] = Effect.fn(
    "ProjectionStore.findChiefOfStaffThreadId",
  )(function* (input) {
    const [row] = yield* sql<{ readonly thread_id: string }>`${selectHolders(input)} LIMIT 1`;
    return row === undefined ? null : ThreadId.make(row.thread_id);
  }, Effect.mapError(shellSnapshotReadError));

  const listChiefOfStaffThreadIds: ProjectionStoreV2Shape["listChiefOfStaffThreadIds"] = Effect.fn(
    "ProjectionStore.listChiefOfStaffThreadIds",
  )(function* (input) {
    return (yield* selectHolders(input)).map((row) => ThreadId.make(row.thread_id));
  }, Effect.mapError(shellSnapshotReadError));

  const listChiefOfStaffByProject: ProjectionStoreV2Shape["listChiefOfStaffByProject"] = Effect.fn(
    "ProjectionStore.listChiefOfStaffByProject",
  )(function* () {
    // Newest first, so the oldest wins a duplicate as it does in findChiefOfStaffThreadId.
    const rows = yield* sql<{ readonly project_id: string; readonly thread_id: string }>`
      SELECT project_id, thread_id FROM ${chiefOfStaffThreads}
        AND json_extract(payload_json, '$.chiefOfStaffScope') = 'project'
      ORDER BY created_at DESC, thread_id DESC
    `;
    return new Map(
      rows.map((row) => [ProjectId.make(row.project_id), ThreadId.make(row.thread_id)] as const),
    );
  }, Effect.mapError(shellSnapshotReadError));

  /** Threads these launched that still have work. Forces its index as the scope lookups do. */
  const activeLaunchedBy = (launcherThreadIds: ReadonlyArray<ThreadId>) => sql`
    orchestration_v2_projection_threads t INDEXED BY orchestration_v2_threads_launched_by_idx
    WHERE t.deleted_at IS NULL AND json_valid(t.payload_json)
      AND json_extract(t.payload_json, '$.launchedByThreadId') IS NOT NULL
      AND json_extract(t.payload_json, '$.launchedByThreadId') IN ${sql.in(launcherThreadIds)}
      AND t.archived_at IS NULL
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = t.thread_id AND r.status IN ${sql.in(LAUNCHED_RUN_STATUSES)}
      )
  `;

  const countActiveLaunchedByThreadId: ProjectionStoreV2Shape["countActiveLaunchedByThreadId"] =
    Effect.fn("ProjectionStore.countActiveLaunchedByThreadId")(
      function* (launcherThreadId) {
        const rows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${activeLaunchedBy([launcherThreadId])}
        `;
        return rows[0]?.count ?? 0;
      },
      (effect, launcherThreadId) =>
        effect.pipe(Effect.mapError(controlReadError(launcherThreadId))),
    );

  const countActiveLaunchedByThreadIds: ProjectionStoreV2Shape["countActiveLaunchedByThreadIds"] =
    Effect.fn("ProjectionStore.countActiveLaunchedByThreadIds")(function* (launcherThreadIds) {
      if (launcherThreadIds.length === 0) return new Map<ThreadId, number>();
      const rows = yield* sql<{ readonly launcher_thread_id: string; readonly count: number }>`
        SELECT json_extract(t.payload_json, '$.launchedByThreadId') AS launcher_thread_id,
          COUNT(*) AS count
        FROM ${activeLaunchedBy(launcherThreadIds)}
        GROUP BY json_extract(t.payload_json, '$.launchedByThreadId')
      `;
      return new Map(
        rows.map((row) => [ThreadId.make(row.launcher_thread_id), row.count] as const),
      );
    }, Effect.mapError(shellSnapshotReadError));

  return {
    findChiefOfStaffThreadId,
    listChiefOfStaffThreadIds,
    listChiefOfStaffByProject,
    countActiveLaunchedByThreadId,
    countActiveLaunchedByThreadIds,
  };
};
