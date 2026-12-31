import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import { ThreadId, ProjectId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { ProjectionStoreSetupError } from "./errors.ts";
import {
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type PayloadRow,
  type ProjectionStoreV2Shape,
  type ProjectionThreadPullRequests,
  decodeEnvironmentId,
  decodeNullableTimestamp,
  decodeProjectId,
  decodePullRequestThread,
  decodeString,
  decodeThreadId,
  decodeThreadPayload,
  shellIndexLineage,
} from "./helpers.ts";
import { ACTIVE_CHIEF_OF_STAFF_THREADS_SQL } from "./chiefOfStaffReads.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import type { ProjectionTimeline } from "./ProjectionTimeline.ts";
import { type ShellQueries, shellSnapshotReadError } from "./shellQueries.ts";

type Deps = ProjectionServices &
  ProjectionReads &
  Pick<ProjectionTimeline, "decodeHistoryTimestamp"> &
  Pick<ShellQueries, "selectShellPendingOperatorActions">;

/** Thread listings read without building shells. */
export const makeShellListings = (ctx: Deps) => {
  const {
    decodeHistoryTimestamp,
    displayJsonField,
    isolateDisplayRow,
    sql,
    selectShellPendingOperatorActions,
  } = ctx;

  const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] =
    Effect.fn("ProjectionStore.getThreadsWithPullRequests")(
      function* (threadId, options) {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`}
            ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
            AND CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.pullRequests') END > 0
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return yield* Effect.forEach(rows, (row) =>
          decodeThreadPayload(row.payload_json).pipe(
            Effect.map((thread): ProjectionThreadPullRequests => ({
              id: thread.id,
              projectId: thread.projectId,
              lineage: thread.lineage,
              settledOverride: thread.settledOverride,
              settledAt: thread.settledAt,
              pullRequests: thread.pullRequests ?? [],
            })),
          ),
        );
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const getThreadWorktreePaths: ProjectionStoreV2Shape["getThreadWorktreePaths"] = (options) =>
    sql<{ readonly thread_id: string; readonly worktree_path: string }>`
        SELECT thread_id, json_extract(payload_json, '$.worktreePath') AS worktree_path
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
          AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
      `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          threadId: ThreadId.make(row.thread_id),
          worktreePath: row.worktree_path,
        })),
      ),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const getPullRequestSnapshot: ProjectionStoreV2Shape["getPullRequestSnapshot"] = Effect.fn(
    "ProjectionStore.getPullRequestSnapshot",
  )(function* ({ threadId, unsettledOnly = false }) {
    const { rows, sequenceRows } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT t.payload_json FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL${
            threadId === undefined
              ? sql` AND t.archived_at IS NULL`
              : sql` AND t.thread_id = ${threadId}`
          }${
            unsettledOnly
              ? sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL
                AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`
              : sql``
          }
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
          SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        `;
        return { rows, sequenceRows };
      }),
    );
    // Decode after releasing the reader, keeping rows and sequence from the same transaction.
    const threads = yield* Effect.forEach(rows, (row) =>
      decodePullRequestThread(row.payload_json).pipe(
        Effect.map((thread) => ({ ...thread, pullRequests: threadPullRequestsOf(thread) })),
      ),
    );
    return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
  }, Effect.mapError(shellSnapshotReadError));

  const listActiveSubagentThreadIds = Effect.fn("ProjectionStore.listActiveSubagentThreadIds")(
    function* () {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND ${displayJsonField("payload_json", "$.lineage.relationshipToParent")} = 'subagent'
      `;
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
    Effect.mapError(shellSnapshotReadError),
  );

  // Migration 002 indexes these exact expressions, so the read takes them from the index instead
  // of parsing every active thread's payload. Changing one here needs a matching index change.
  const indexedField = (path: string, read: "json_extract" | "json_type" = "json_extract") =>
    sql.literal(`CASE WHEN json_valid(t.payload_json) THEN ${read}(t.payload_json, '${path}') END`);
  // The planner otherwise scans the whole (thread_id, type, status) index for this list.
  const PENDING_ITEMS_INDEX = sql.literal(
    "INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx",
  );
  const chiefOfStaffThreads = sql.literal(ACTIVE_CHIEF_OF_STAFF_THREADS_SQL);
  const listActiveShellIndex = Effect.fn("ProjectionStore.listActiveShellIndex")(function* () {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: unknown;
      readonly root_thread_id: unknown;
      readonly side_chat: number | null;
      readonly workflow_step: number | null;
      readonly delegated_from_type: string | null;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
      readonly chief_of_staff_scope: "global" | "project" | null;
      readonly may_be_live: number;
      readonly has_remote_tasks: number;
    }>`
        SELECT
          t.thread_id,
          t.project_id,
          ${indexedField("$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${indexedField("$.lineage.parentThreadId")} AS parent_thread_id,
          ${indexedField("$.lineage.rootThreadId")} AS root_thread_id,
          ${indexedField("$.lineage.sideChat")} AS side_chat,
          ${indexedField("$.lineage.workflowStep")} AS workflow_step,
          ${indexedField("$.delegatedFrom", "json_type")} AS delegated_from_type,
          ${indexedField("$.settledOverride")} AS settled_override,
          ${indexedField("$.settledAt")} AS settled_at,
          -- Few threads hold a role, so its own partial index answers this without their payloads.
          CASE
            WHEN t.rowid IN (
              SELECT rowid FROM ${chiefOfStaffThreads}
                AND json_extract(payload_json, '$.chiefOfStaffScope') = 'global'
            ) THEN 'global'
            WHEN t.rowid IN (
              SELECT rowid FROM ${chiefOfStaffThreads}
                AND json_extract(payload_json, '$.chiefOfStaffScope') = 'project'
            ) THEN 'project'
          END AS chief_of_staff_scope,
          -- A superset of isLiveSubagentShell: the sources of its run status, pending request,
          -- and pending background work. Each source is one list for the whole read, found
          -- through its partial index, so finished threads cost no lookups.
          (
            t.thread_id IN (
              SELECT r.thread_id FROM orchestration_v2_projection_runs r
              WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
            OR t.thread_id IN (
              SELECT request.thread_id FROM orchestration_v2_projection_runtime_requests request
              WHERE request.status = 'pending'
            )
            OR t.thread_id IN (
              SELECT task.thread_id FROM orchestration_v2_projection_subagents task
              WHERE task.origin = 'app_owned' AND task.status = 'paused'
            )
            -- Same predicates as the shell's pending item and link reads, for their partial indexes.
            OR t.thread_id IN (
              SELECT item.thread_id
              FROM orchestration_v2_projection_turn_items item ${PENDING_ITEMS_INDEX}
              WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
            )
            OR t.thread_id IN (
              SELECT link_request.thread_id FROM orchestration_v2_projection_turn_items link_request
              WHERE link_request.type = 'link_request' AND link_request.status = 'waiting'
            )
            OR t.thread_id IN (
              SELECT provider_thread.thread_id
              FROM orchestration_v2_projection_provider_threads provider_thread
              WHERE CASE WHEN json_valid(provider_thread.payload_json)
                THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                ELSE 0 END
            )
            -- Only a thread with a pull request link reads its payload. CASE, not AND: SQLite
            -- 3.50 evaluates both AND operands here.
            OR CASE WHEN ${indexedField("$.pullRequests[0]", "json_type")} IS NOT NULL
              THEN EXISTS (
                SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') link
                WHERE CASE WHEN link.type = 'object' THEN json_type(link.value, '$.watch') END IS NOT NULL
              )
              ELSE 0 END
          ) AS may_be_live,
          -- One list for the whole read, found through the child_thread_id index. A lookup per
          -- thread would parse the payload of every subagent row.
          t.thread_id IN (
            SELECT subagent.thread_id FROM orchestration_v2_projection_subagents subagent
            WHERE subagent.origin = 'app_owned'
              AND subagent.child_thread_id IS NULL
              AND CASE WHEN json_valid(subagent.payload_json)
                THEN json_type(subagent.payload_json, '$.remoteChild') = 'object' ELSE 0 END
          ) AS has_remote_tasks
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
        ORDER BY t.updated_at ASC, t.thread_id ASC
      `;
    return (yield* Effect.forEach(rows, (row) =>
      isolateDisplayRow(
        Effect.gen(function* () {
          const settledAt = yield* decodeNullableTimestamp(row.settled_at);
          return {
            id: yield* decodeThreadId(row.thread_id),
            projectId: yield* decodeProjectId(row.project_id),
            lineage: yield* shellIndexLineage(row),
            hasDelegatedFrom:
              row.delegated_from_type !== null && row.delegated_from_type !== "null",
            ...(row.chief_of_staff_scope === null
              ? {}
              : { chiefOfStaffScope: row.chief_of_staff_scope }),
            settledOverride:
              row.settled_override === "settled" || row.settled_override === "active"
                ? row.settled_override
                : null,
            settledAt,
            mayBeLive: row.may_be_live === 1,
            hasRemoteTasks: row.has_remote_tasks === 1,
          } satisfies ActiveShellIndexEntry;
        }),
        { threadId: row.thread_id, record: "shell index" },
      ),
    )).filter((row) => row !== null);
  }, Effect.mapError(shellSnapshotReadError));

  const listPendingOperatorActions = Effect.fn("ProjectionStore.listPendingOperatorActions")(
    function* (threadIds: ReadonlyArray<ThreadId>) {
      if (threadIds.length === 0) return [];
      const rows = yield* selectShellPendingOperatorActions(threadIds, false);
      return rows.map((row) => ({
        threadId: ThreadId.make(row.thread_id),
        kind: row.kind,
        id: row.action_id,
        createdAt: row.created_at,
      }));
    },
    Effect.mapError(shellSnapshotReadError),
  );

  const listActiveThreads = Effect.fn("ProjectionStore.listActiveThreads")(function* (
    projectId?: ProjectId,
  ) {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly title: string;
      readonly updated_at: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: unknown;
      readonly root_thread_id: unknown;
      readonly side_chat: number | null;
      readonly workflow_step: number | null;
      readonly delegated_from_environment_id: string | null;
      readonly delegated_from_thread_id: string | null;
      readonly delegated_from_title: string | null;
      readonly chief_of_staff_scope: unknown;
      readonly launched_by_thread_id: unknown;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
    }>`
        SELECT
          t.thread_id,
          t.project_id,
          t.title,
          t.updated_at,
          ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${displayJsonField("t.payload_json", "$.lineage.parentThreadId")} AS parent_thread_id,
          ${displayJsonField("t.payload_json", "$.lineage.rootThreadId")} AS root_thread_id,
          ${displayJsonField("t.payload_json", "$.lineage.sideChat")} AS side_chat,
          ${displayJsonField("t.payload_json", "$.lineage.workflowStep")} AS workflow_step,
          ${displayJsonField("t.payload_json", "$.delegatedFrom.environmentId")} AS delegated_from_environment_id,
          ${displayJsonField("t.payload_json", "$.delegatedFrom.threadId")} AS delegated_from_thread_id,
          ${displayJsonField("t.payload_json", "$.delegatedFrom.title")} AS delegated_from_title,
          ${displayJsonField("t.payload_json", "$.chiefOfStaffScope")} AS chief_of_staff_scope,
          ${displayJsonField("t.payload_json", "$.launchedByThreadId")} AS launched_by_thread_id,
          ${displayJsonField("t.payload_json", "$.settledOverride")} AS settled_override,
          ${displayJsonField("t.payload_json", "$.settledAt")} AS settled_at
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL${projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`}
      `;
    return (yield* Effect.forEach(rows, (row) =>
      isolateDisplayRow(
        Effect.gen(function* () {
          return {
            id: yield* decodeThreadId(row.thread_id),
            projectId: yield* decodeProjectId(row.project_id),
            title: row.title,
            lineage: yield* shellIndexLineage(row),
            ...(row.delegated_from_environment_id === null || row.delegated_from_thread_id === null
              ? {}
              : {
                  delegatedFrom: {
                    environmentId: yield* decodeEnvironmentId(row.delegated_from_environment_id),
                    threadId: yield* decodeThreadId(row.delegated_from_thread_id),
                    title: yield* decodeString(row.delegated_from_title ?? ""),
                  },
                }),
            ...(row.chief_of_staff_scope === "project" || row.chief_of_staff_scope === "global"
              ? { chiefOfStaffScope: row.chief_of_staff_scope }
              : {}),
            ...(row.launched_by_thread_id === null
              ? {}
              : { launchedByThreadId: yield* decodeThreadId(row.launched_by_thread_id) }),
            settledOverride:
              row.settled_override === "settled" || row.settled_override === "active"
                ? row.settled_override
                : null,
            settledAt: yield* decodeNullableTimestamp(row.settled_at),
            updatedAt: yield* decodeHistoryTimestamp(row.updated_at),
          } satisfies ActiveThreadListEntry;
        }),
        { threadId: row.thread_id, record: "active thread" },
      ),
    )).filter((row) => row !== null);
  }, Effect.mapError(shellSnapshotReadError));

  const listOlderSettledThreads: ProjectionStoreV2Shape["listOlderSettledThreads"] = Effect.fn(
    "ProjectionStore.listOlderSettledThreads",
  )(function* ({ before, projectIds, limit }) {
    // ISO strings in one format, so string order is time order.
    const older = sql`
        SELECT t.thread_id, t.project_id,
          ${displayJsonField("t.payload_json", "$.settledAt")} AS settled_at
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} IS NOT 'subagent'
          AND ${displayJsonField("t.payload_json", "$.lineage.sideChat")} IS NOT 1
          AND ${displayJsonField("t.payload_json", "$.lineage.workflowStep")} IS NOT 1
          AND ${displayJsonField("t.payload_json", "$.delegatedFrom")} IS NULL
          AND ${displayJsonField("t.payload_json", "$.settledOverride")} = 'settled'
          -- Shell snapshots always send a Chief of Staff thread, so it is never an older one to load.
          AND t.rowid NOT IN (SELECT rowid FROM ${chiefOfStaffThreads})
          AND typeof(${displayJsonField("t.payload_json", "$.settledAt")}) = 'text'
          AND julianday(${displayJsonField("t.payload_json", "$.settledAt")}) IS NOT NULL${
            projectIds === undefined ? sql`` : sql` AND t.project_id IN ${sql.in(projectIds)}`
          }
      `;
    const belowCursor =
      before.threadId === undefined
        ? sql`older.settled_at < ${before.settledAt}`
        : sql`older.settled_at <= ${before.settledAt}
              AND (older.settled_at < ${before.settledAt} OR older.thread_id > ${before.threadId})`;
    const pageRows =
      limit === 0
        ? []
        : yield* sql<{ readonly thread_id: string; readonly settled_at: string }>`
              WITH older AS (${older})
              SELECT older.thread_id, older.settled_at FROM older
              WHERE ${belowCursor}
              ORDER BY older.settled_at DESC, older.thread_id ASC
              LIMIT ${limit}
            `;
    const countRows =
      limit !== 0
        ? []
        : yield* sql<{ readonly project_id: string; readonly count: number }>`
              WITH older AS (${older})
              SELECT older.project_id, COUNT(*) AS count FROM older
              WHERE ${belowCursor}
              GROUP BY older.project_id
            `;
    const lastScannedRow = pageRows.length === limit ? pageRows.at(-1) : undefined;
    const nextCursor =
      lastScannedRow === undefined
        ? null
        : yield* isolateDisplayRow(
            Effect.gen(function* () {
              yield* decodeHistoryTimestamp(lastScannedRow.settled_at);
              return {
                settledAt: lastScannedRow.settled_at,
                threadId: yield* decodeThreadId(lastScannedRow.thread_id),
              };
            }),
            { threadId: lastScannedRow.thread_id, record: "older settled cursor" },
          );
    return {
      nextCursor,
      threadIds: pageRows.map((row) => ThreadId.make(row.thread_id)),
      counts: countRows.map((row) => ({
        projectId: ProjectId.make(row.project_id),
        count: row.count,
      })),
    };
  }, Effect.mapError(shellSnapshotReadError));

  return {
    getThreadsWithPullRequests,
    getThreadWorktreePaths,
    getPullRequestSnapshot,
    listActiveSubagentThreadIds,
    listActiveShellIndex,
    listPendingOperatorActions,
    listActiveThreads,
    listOlderSettledThreads,
  };
};
