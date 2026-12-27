import {
  MAX_WAVE_SEATS,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";

type WakeGroupRow = {
  readonly parent_thread_id: ThreadId;
  readonly parent_run_id: RunId;
  readonly wake_group: string;
  readonly state: "open" | "settled_notice_owed" | "settled_delivered" | "disposed";
  readonly member_count: number;
  readonly settled_notice_id: string | null;
};

export const MAX_WAKE_GROUP_MEMBERS = MAX_WAVE_SEATS;
export const wakeGroupAdmissionError = `Wake group is closed or already has ${MAX_WAKE_GROUP_MEMBERS} members.`;

export const isWakeGroupClearance = (event: OrchestrationV2DomainEvent) =>
  event.type === "wake-group.updated" &&
  (event.payload.state === "disposed" || event.payload.state === "settled_delivered");

export const make = (sql: SqlClient.SqlClient) => {
  const select = sql`
    SELECT parent_thread_id, parent_run_id, wake_group, state, settled_notice_id,
      json_array_length(member_task_ids_json) AS member_count
    FROM orchestration_v2_projection_wake_groups
  `;
  return {
    get: (threadId: ThreadId, runId: RunId, group: string) =>
      sql<WakeGroupRow>`
        ${select}
        WHERE parent_thread_id = ${threadId} AND parent_run_id = ${runId} AND wake_group = ${group}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map(([row]) => row),
      ),
    members: (threadId: ThreadId, runId: RunId, group: string) =>
      sql<{ readonly task_id: NodeId }>`
        SELECT member.value AS task_id
        FROM orchestration_v2_projection_wake_groups
        CROSS JOIN json_each(member_task_ids_json) member
        WHERE parent_thread_id = ${threadId} AND parent_run_id = ${runId} AND wake_group = ${group}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.map((row) => row.task_id)),
      ),
    outstanding: (threadId?: ThreadId, runId?: RunId) =>
      sql<WakeGroupRow>`
        ${select}
        WHERE state IN ('open', 'settled_notice_owed')
        ${threadId === undefined ? sql`` : sql`AND parent_thread_id = ${threadId}`}
        ${runId === undefined ? sql`` : sql`AND parent_run_id = ${runId}`}
        ORDER BY parent_thread_id, parent_run_id, wake_group
      `.pipe(NodeSqliteClient.readOnly),
    hasOutstandingWakeGroup: (threadId: ThreadId) =>
      sql`
        SELECT 1 FROM orchestration_v2_projection_wake_groups
        WHERE parent_thread_id = ${threadId} AND state IN ('open', 'settled_notice_owed')
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.length > 0),
      ),
    apply: Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      if (event.type === "wake-group.updated") {
        const { parentRunId, wakeGroup, state, settledNoticeId } = event.payload;
        yield* sql`
          UPDATE orchestration_v2_projection_wake_groups
          SET state = ${state}, settled_notice_id = COALESCE(${settledNoticeId ?? null}, settled_notice_id),
            updated_at = ${DateTime.formatIso(event.occurredAt)}
          WHERE parent_thread_id = ${event.threadId} AND parent_run_id = ${parentRunId}
            AND wake_group = ${wakeGroup} AND (
              (state = 'open' AND ${state} = 'settled_notice_owed')
              OR (state = 'settled_notice_owed' AND ${state} = 'settled_delivered')
              OR (state IN ('open', 'settled_notice_owed') AND ${state} = 'disposed')
              -- The provider dropped the accepted notice unread, so that same notice is owed again.
              OR (state = 'settled_delivered' AND ${state} = 'settled_notice_owed'
                AND settled_notice_id = ${settledNoticeId ?? null})
            )
        `;
      } else if (
        event.type === "run.updated" &&
        event.payload.delegatedCompletion !== undefined &&
        event.payload.delegatedCompletion.disposition !== "open"
      ) {
        yield* sql`
          UPDATE orchestration_v2_projection_wake_groups
          SET state = 'disposed', updated_at = ${DateTime.formatIso(event.occurredAt)}
          WHERE parent_thread_id = ${event.threadId} AND parent_run_id = ${event.payload.id}
            AND state IN ('open', 'settled_notice_owed')
        `;
      } else if (event.type === "subagent.updated") {
        const { id, threadId, runId, wakeGroup, origin } = event.payload;
        if (origin !== "app_owned" || runId === null || wakeGroup === undefined) return;
        const now = DateTime.formatIso(event.occurredAt);
        yield* sql`
          INSERT INTO orchestration_v2_projection_wake_groups
            (parent_thread_id, parent_run_id, wake_group, state, member_task_ids_json, created_at, updated_at)
          VALUES (${threadId}, ${runId}, ${wakeGroup}, 'open', json_array(${id}), ${now}, ${now})
          ON CONFLICT(parent_thread_id, parent_run_id, wake_group) DO UPDATE SET
            member_task_ids_json = json_insert(member_task_ids_json, '$[#]', ${id}),
            updated_at = excluded.updated_at
          WHERE state = 'open' AND NOT EXISTS (
            SELECT 1 FROM json_each(member_task_ids_json) WHERE value = ${id}
          )
        `;
      }
    }),
  };
};
