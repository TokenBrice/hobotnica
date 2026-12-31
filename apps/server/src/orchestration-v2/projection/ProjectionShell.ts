import { type OrchestrationV2ShellThreadStatus, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { normalizeProjectPathForComparison } from "@hobotnica/shared/path";
import { ProjectionStoreReadError } from "./errors.ts";
import {
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type PayloadRow,
  type ProjectionStoreV2Shape,
  type ShellSnapshotOptions,
  decodeThreadPayload,
  encodeIdList,
  shellStatusFromStoredRunStatus,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import type { ProjectionTimeline } from "./ProjectionTimeline.ts";
import { makeShellQueries, shellSnapshotReadError } from "./shellQueries.ts";
import { makeShellDecoder } from "./shellDecoder.ts";
import { makeShellListings } from "./shellListings.ts";
import { makeSettlementReads } from "./settlementReads.ts";
import { makeChiefOfStaffReads } from "./chiefOfStaffReads.ts";

type ProjectionShellDeps = ProjectionServices & ProjectionReads & ProjectionTimeline;

/** Thread shell rows, shell snapshots and active thread listings. */
export const makeProjectionShell = (ctx: ProjectionShellDeps) => {
  const { displayJsonField, lastExecutedRunWhere, presentedShellRunId, sql } = ctx;
  const queries = makeShellQueries(ctx);
  const { selectShellThreadRows, loadShellRowsWithForkSources } = queries;
  const decoder = makeShellDecoder(ctx);
  const { decodeShellRows } = decoder;
  const {
    getThreadsWithPullRequests,
    getThreadWorktreePaths,
    getPullRequestSnapshot,
    listActiveSubagentThreadIds,
    listActiveShellIndex,
    listPendingOperatorActions,
    listActiveThreads,
    listOlderSettledThreads,
  } = makeShellListings({ ...ctx, ...queries });
  const { getSettlementCandidates } = makeSettlementReads({ ...ctx, ...queries, ...decoder });

  const readShellSnapshotRows = Effect.fn("ProjectionStore.readShellSnapshotRows")(function* (
    options: ShellSnapshotOptions | undefined,
  ) {
    const worktreeKey =
      options?.worktreePath === undefined
        ? undefined
        : normalizeProjectPathForComparison(options.worktreePath);
    // The path index cannot match a row whose stored worktree is unreadable.
    if (worktreeKey !== undefined && options?.isolateUnreadable !== true) {
      const [unclassified] = yield* sql<PayloadRow>`
          SELECT t.payload_json FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            ${options?.location === "active" ? sql`AND t.archived_at IS NULL` : sql``}
            ${options?.location === "archive" ? sql`AND t.archived_at IS NOT NULL` : sql``}
            ${options?.projectId === undefined ? sql`` : sql`AND t.project_id = ${options.projectId}`}
            ${options?.threadIds === undefined ? sql`` : sql`AND t.thread_id IN (SELECT value FROM json_each(${encodeIdList(options.threadIds)}))`}
            AND CASE WHEN json_valid(t.payload_json) THEN
              json_type(t.payload_json, '$.worktreePath') IN ('text', 'null')
                AND trim(${displayJsonField("t.payload_json", "$.worktreePath")}) IS NOT ''
            END IS NOT TRUE
          LIMIT 1
        `;
      if (unclassified !== undefined) yield* decodeThreadPayload(unclassified.payload_json);
    }
    const targetThreadRows = (yield* selectShellThreadRows(undefined, options)).filter(
      (row) =>
        worktreeKey === undefined ||
        (typeof row.worktree_path === "string" &&
          normalizeProjectPathForComparison(row.worktree_path) === worktreeKey),
    );
    return yield* loadShellRowsWithForkSources(targetThreadRows, true);
  });

  const decodeShellSnapshot = Effect.fn("ProjectionStore.decodeShellSnapshot")(function* (
    rows: Effect.Success<ReturnType<typeof readShellSnapshotRows>>,
    strict: boolean,
  ) {
    const shells = yield* decodeShellRows(rows, strict);
    return {
      schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
      snapshotSequence: rows.sequenceRows[0]?.snapshot_sequence ?? 0,
      threads: shells.filter((thread) => thread.archivedAt === null),
      archivedThreads: shells.filter((thread) => thread.archivedAt !== null),
    };
  }, Effect.mapError(shellSnapshotReadError));

  const readShellSnapshot: ProjectionStoreV2Shape["readShellSnapshot"] = (options) =>
    readShellSnapshotRows(options).pipe(
      Effect.mapError(shellSnapshotReadError),
      Effect.map((rows) => decodeShellSnapshot(rows, options?.isolateUnreadable !== true)),
    );

  const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
    sql.withTransaction(readShellSnapshotRows(options)).pipe(
      Effect.mapError(shellSnapshotReadError),
      Effect.flatMap((rows) => decodeShellSnapshot(rows, options?.isolateUnreadable !== true)),
    );

  const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const initialRows = yield* selectShellThreadRows(threadId);
          if (initialRows.length === 0) return null;
          const rows = yield* loadShellRowsWithForkSources(initialRows, false);
          const shells = yield* decodeShellRows(rows, true);
          return shells[0] ?? null;
        }),
      )
      .pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

  const getInactiveThreadStatuses: ProjectionStoreV2Shape["getInactiveThreadStatuses"] = Effect.fn(
    "ProjectionStore.getInactiveThreadStatuses",
  )(function* (threadIds) {
    // The active index has ruled out activity and background work. Use the shell's run
    // selection to skip hidden compactions, rolled-back turns and held queues.
    const rows = yield* sql<{
      id: string;
      status: string | null;
      presented_id: string | null;
      failed_id: string | null;
    }>`
      SELECT requested.value AS id, presented.status, presented.run_id AS presented_id,
        (
          SELECT CASE WHEN candidate.status = 'failed' THEN candidate.run_id END
          FROM orchestration_v2_projection_runs candidate
            INDEXED BY orchestration_v2_projection_runs_last_executed_idx
          WHERE candidate.thread_id = requested.value
            AND ${lastExecutedRunWhere("candidate")}
            AND NOT (
              candidate.status = 'cancelled'
              AND ${displayJsonField("candidate.payload_json", "$.startedAt")} IS NULL
            )
          ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
            candidate.ordinal DESC, candidate.run_id DESC
          LIMIT 1
        ) AS failed_id
      FROM json_each(${encodeIdList(threadIds)}) AS requested
      LEFT JOIN orchestration_v2_projection_runs presented
        ON presented.run_id = ${presentedShellRunId(sql.literal("requested.value"))}
    `.pipe(Effect.mapError(shellSnapshotReadError));
    const statuses = new Map<ThreadId, OrchestrationV2ShellThreadStatus>();
    const ambiguous: ThreadId[] = [];
    for (const row of rows) {
      const id = ThreadId.make(row.id);
      // ProjectionShell can override the presented run with a usage-limited failure.
      if (row.failed_id !== null && row.failed_id !== row.presented_id) ambiguous.push(id);
      else statuses.set(id, shellStatusFromStoredRunStatus(row.status));
    }
    if (ambiguous.length > 0) {
      const snapshot = yield* getShellSnapshot({ threadIds: ambiguous });
      for (const shell of snapshot.threads) statuses.set(shell.id, shell.status);
    }
    return statuses;
  });

  return {
    getSettlementCandidates,
    getThreadsWithPullRequests,
    getThreadWorktreePaths,
    readShellSnapshot,
    getPullRequestSnapshot,
    getShellSnapshot,
    getInactiveThreadStatuses,
    listActiveSubagentThreadIds,
    listActiveShellIndex,
    listPendingOperatorActions,
    listActiveThreads,
    listOlderSettledThreads,
    ...makeChiefOfStaffReads(ctx),
    getThreadShell,
  };
};

export type ProjectionShell = ReturnType<typeof makeProjectionShell>;
