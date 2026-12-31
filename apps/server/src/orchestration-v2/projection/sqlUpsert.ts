import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  ThreadId,
  NodeId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/**
 * Whether an event bumps its thread's `updatedAt` to `occurredAt`, in SQLite and in memory alike.
 * Thread events carry their own `updatedAt`; wave and wake-group bookkeeping is not activity.
 */
export const EVENT_TOUCHES_THREAD: Readonly<Record<OrchestrationV2DomainEvent["type"], boolean>> = {
  "wave.created": false,
  "wave.synthesis.updated": false,
  "wave.member.launched": false,
  "wave.member.settled": false,
  "wave.settled": false,
  "wave.stopping": false,
  "thread.created": false,
  "thread.deleted": false,
  "thread.settled": false,
  "thread.unsettled": false,
  "thread.snoozed": false,
  "thread.unsnoozed": false,
  "thread.pinned": false,
  "thread.auto-settle-set": false,
  "thread.chief-of-staff-updated": false,
  "thread.unpinned": false,
  "thread.pin-reordered": false,
  "thread.active-reordered": false,
  "thread.tags-updated": false,
  "thread.visited": false,
  "thread.marked-unread": false,
  "thread.metadata-updated": false,
  "thread.pull-request-synced": false,
  "thread.issue-synced": false,
  "thread.runtime-mode-updated": false,
  "thread.interaction-mode-updated": false,
  "thread.model-selection-updated": false,
  "thread.provider-switched": false,
  "thread.guest-share-updated": false,
  "thread.pull-request-link-updated": false,
  "thread.visit-recorded": false,
  "run.checkpoint.updated": false,
  "run.workspace-artifact.updated": false,
  "thread.worktree-cleanup.updated": false,
  "thread.checkpoint-operation.updated": false,
  "wake-group.updated": false,
  "run.created": true,
  "run.updated": true,
  "run.background-work-cancelled": true,
  "run.output-submitted": true,
  "run-attempt.created": true,
  "run-attempt.updated": true,
  "node.updated": true,
  "subagent.updated": true,
  "delegated_task.paused": true,
  "provider-session.attached": true,
  "provider-session.updated": true,
  "provider-session.detached": true,
  "provider-thread.updated": true,
  "provider-turn.updated": true,
  "runtime-request.updated": true,
  "message.updated": true,
  "turn-item.updated": true,
  "plan.updated": true,
  "checkpoint-scope.created": true,
  "context-handoff.updated": true,
  "context-transfer.created": true,
  "context-transfer.updated": true,
};

// The provider batch owns the writer, so no other write can change these rows before it commits.
export interface ProviderBatchProjection {
  readonly nodeReads: Map<NodeId, string | undefined>;
  /** Thread `updated_at` bumps, written once by `writeThreadTouches` before the batch commits. */
  readonly threadTouches: Map<ThreadId, string>;
}
export class ProviderBatchProjectionState extends Context.Reference<
  ProviderBatchProjection | undefined
>("hobotnica/orchestration-v2/ProjectionStore/ProviderBatchProjectionState", {
  defaultValue: () => undefined,
}) {}

// Runs per projected event or once per batch; the projection or batch commit span traces it.
export const writeThreadTouches = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  touches: ReadonlyMap<ThreadId, string>,
) {
  for (const [threadId, updatedAt] of touches) {
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET
        updated_at = ${updatedAt},
        payload_json = json_set(payload_json, '$.updatedAt', ${updatedAt})
      WHERE thread_id = ${threadId}
    `;
  }
});

export function upsertById<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  next: T,
): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }

  const updated = [...items];
  updated[index] = next;
  return updated;
}

/** Adapters resend whole rosters without runs, so a task keeps the run it first appeared under. */
export function attributePendingBackgroundTasks(
  next: OrchestrationV2ProviderThread,
  previous: Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks"> | undefined,
  runId: OrchestrationV2DomainEvent["runId"],
  occurredAt: DateTime.Utc,
): OrchestrationV2ProviderThread {
  const tasks = next.pendingBackgroundTasks ?? [];
  if (tasks.length === 0) return next;
  const known = new Map(
    (previous?.pendingBackgroundTasks ?? []).map((task) => [task.taskId, task]),
  );
  return {
    ...next,
    pendingBackgroundTasks: tasks.map(({ needsUserActionAt: _, ...task }) => {
      const prior = known.get(task.taskId);
      const owner = task.runId ?? (prior === undefined ? runId : prior.runId);
      const markedAt = prior?.needsUserAction === true ? prior.needsUserActionAt : undefined;
      return {
        ...task,
        ...(owner === undefined ? {} : { runId: owner }),
        ...(task.needsUserAction === true
          ? { needsUserActionAt: markedAt ?? DateTime.formatIso(occurredAt) }
          : {}),
      };
    }),
  };
}

export function upsertProviderTurn(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  next: OrchestrationV2ProviderTurn,
): Array<OrchestrationV2ProviderTurn> {
  const current = turns.find((turn) => turn.id === next.id);
  return upsertById(turns, {
    ...next,
    ...((next.tokenUsage ?? current?.tokenUsage) === undefined
      ? {}
      : { tokenUsage: next.tokenUsage ?? current?.tokenUsage }),
    ...(current?.turnTokenUsage !== undefined &&
    (next.turnTokenUsage === undefined ||
      (current.turnTokenUsage.usageStatus === "complete" &&
        next.turnTokenUsage.usageStatus !== "complete") ||
      (current.turnTokenUsage.usageStatus === "partial" &&
        next.turnTokenUsage.usageStatus === "unavailable"))
      ? { turnTokenUsage: current.turnTokenUsage }
      : {}),
  });
}

/**
 * Inserts a projection row, or overwrites every non-key column with the incoming value.
 * `merge` replaces that overwrite for columns whose stored value is fenced or merged.
 */
export const upsertProjectionRow = (
  sql: SqlClient.SqlClient,
  table: string,
  key: string,
  row: Readonly<Record<string, unknown>>,
  merge: Readonly<Record<string, Statement.Fragment>> = {},
) => {
  const columns = Object.keys(row);
  return sql`
    INSERT INTO ${sql(table)} (${sql.csv(columns.map((column) => sql`${sql(column)}`))})
    VALUES (${sql.csv(columns.map((column) => sql`${row[column]}`))})
    ON CONFLICT(${sql(key)})
    DO UPDATE SET ${sql.csv(
      columns
        .filter((column) => column !== key)
        .map((column) => sql`${sql(column)} = ${merge[column] ?? sql`excluded.${sql(column)}`}`),
    )}
  `;
};

/**
 * `upsertProjectionRow` for rows that stream: SQLite rewrites every index over a column named in
 * SET, so a repeat of the stored row names only `mutable`. A row whose other columns differ, such
 * as one that moved to another run, takes the full upsert.
 */
export const upsertStreamedProjectionRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  table: string,
  key: string,
  row: Readonly<Record<string, unknown>>,
  mutable: ReadonlyArray<string>,
) {
  const columns = Object.keys(row);
  const guarded = columns.filter((column) => column !== key && !mutable.includes(column));
  const written = yield* sql`
    INSERT INTO ${sql(table)} (${sql.csv(columns.map((column) => sql`${sql(column)}`))})
    VALUES (${sql.csv(columns.map((column) => sql`${row[column]}`))})
    ON CONFLICT(${sql(key)})
    DO UPDATE SET ${sql.csv(mutable.map((column) => sql`${sql(column)} = excluded.${sql(column)}`))}
    WHERE ${sql.and(
      guarded.map((column) => sql`${sql(table)}.${sql(column)} IS excluded.${sql(column)}`),
    )}
    RETURNING 1 AS written
  `;
  if (written.length === 0) yield* upsertProjectionRow(sql, table, key, row);
});
