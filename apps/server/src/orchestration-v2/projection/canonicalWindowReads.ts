import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import type * as Statement from "effect/sql/Statement";
import { projectTurnItemForWire } from "../WireProjection.ts";
import {
  projectedRowBoundedSnapshotEncodedBytes,
  projectedRowEncodedBytes,
  THREAD_HISTORY_PAGE_POLICY,
} from "../threadHistoryPaging.ts";
import {
  type PayloadRow,
  type ProjectionRecordField,
  type ProjectionWindow,
  encodeIdList,
  nullableStringField,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ReadSupport } from "./readSupport.ts";
import type { WindowReads } from "./windowReads.ts";
import type { CanonicalItemRow, DecodeCanonicalItem } from "./canonicalItems.ts";

type Deps = Pick<ProjectionServices, "sql"> &
  Pick<ReadSupport, "LIVE_NODES_INDEX" | "displayJsonField"> &
  Pick<WindowReads, "presentedShellRunId" | "retainedWindowRows">;

/** Canonical rows of a bounded history window. */
export const makeCanonicalWindowReads = (ctx: Deps) => {
  const { sql, LIVE_NODES_INDEX, displayJsonField, presentedShellRunId, retainedWindowRows } = ctx;

  // A todo list is never closed when its run ends, so a long thread holds an active one per
  // old run. Counting those as live work drags each run's nodes and subagents into every window.
  const todoListOfSettledRun = (row: Statement.Fragment) => sql`(
      ${row}.kind = 'todo_list' AND ${row}.run_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS todo_run
          INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE todo_run.run_id = ${row}.run_id
          AND todo_run.status IN ('queued','preparing','starting','running','waiting')
      ))`;

  /* The canonical read owns the span. */
  const readWindow = Effect.fnUntraced(function* (
    threadId: ThreadId,
    window: ProjectionWindow,
    decodeItem: DecodeCanonicalItem,
  ) {
    const cold =
      window.userTurnLimit !== undefined &&
      window.historyAnchor === undefined &&
      Number.isSafeInteger(window.rowLimit) &&
      window.rowLimit > 0;
    const candidates = yield* sql<
      Omit<CanonicalItemRow, "payload_json"> & {
        payload_json: string | null;
        item_rowid: number;
        type: OrchestrationV2TurnItem["type"];
        payload_bytes: number;
      }
    >`
          ${yield* retainedWindowRows(threadId, window)}
          SELECT retained.item_rowid, retained.turn_item_id, item.type,
            ${cold ? sql`NULL` : sql`item.payload_json`} AS payload_json,
            octet_length(item.payload_json) AS payload_bytes, tail.turn_item_id AS work_last_id,
            deferred.last_ordinal AS work_last_ordinal, deferred.item_count AS work_item_count
          FROM retained
          CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.rowid = retained.item_rowid
          LEFT JOIN deferred_work deferred ON deferred.run_id = item.run_id
            AND deferred.first_ordinal = item.ordinal
          LEFT JOIN orchestration_v2_projection_turn_items tail
            ON tail.turn_item_id = (
              SELECT turn_item_id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = item.thread_id AND ordinal = deferred.last_ordinal
              ORDER BY turn_item_id DESC LIMIT 1
            )
          ORDER BY retained.ordinal ASC, retained.turn_item_id ASC
        `;
    if (!cold) {
      const decoded = yield* Effect.forEach(candidates, (row) =>
        decodeItem({ ...row, payload_json: row.payload_json! }),
      );
      return decoded.filter((item) => item !== null);
    }
    const newestFirst = candidates.toReversed();
    // The wire pass charges local items twice and inherited items once.
    const copies = window.requiredRunId === undefined ? 2 : 1;
    const items: OrchestrationV2TurnItem[] = [];
    let remaining: number = THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes;
    for (let start = 0; start < newestFirst.length;) {
      // The first item may be a hidden watermark. Keep an overflow row for the
      // cursor even if the first visible item alone exceeds the budget.
      const dependenciesOnly = remaining < 0 && items.length >= 3;
      let stop = dependenciesOnly ? newestFirst.length : start;
      let estimate = 0;
      let raw = 0;
      while (stop < newestFirst.length) {
        const row = newestFirst[stop]!;
        raw += row.payload_bytes;
        if (
          stop > start &&
          (raw > THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes || estimate > remaining)
        )
          break;
        stop++;
        const omitsBody =
          row.type === "command_execution" ||
          row.type === "dynamic_tool" ||
          row.type === "file_change";
        estimate += copies * (omitsBody ? Math.min(row.payload_bytes, 1024) : row.payload_bytes);
      }
      // Interrupt requests are dependencies even when their turn is off screen.
      const batch = dependenciesOnly
        ? newestFirst.slice(start).filter((row) => row.type === "run_interrupt_request")
        : newestFirst.slice(start, stop);
      start = stop;
      if (batch.length === 0) break;
      const bodies = yield* sql<PayloadRow & { item_rowid: number }>`
            SELECT item.rowid AS item_rowid, item.payload_json
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.rowid IN ${sql.in(batch.map((row) => row.item_rowid))}
          `;
      const byRowid = new Map(bodies.map((row) => [row.item_rowid, row.payload_json]));
      for (const row of batch) {
        const item = yield* decodeItem({ ...row, payload_json: byRowid.get(row.item_rowid)! });
        if (item === null) continue;
        items.push(item);
        // Refill if projection or unreadable rows made the estimated batch too small.
        if (start < newestFirst.length && items.length > 1) {
          const projected = {
            sourceThreadId: threadId,
            sourceItemId: item.id,
            visibility: "local" as const,
            position: 0,
            item: projectTurnItemForWire(item),
          };
          remaining -=
            copies === 2
              ? projectedRowBoundedSnapshotEncodedBytes(projected, threadId)
              : projectedRowEncodedBytes(projected);
        }
      }
    }
    return items.reverse();
  });

  /** The stored rows of a history window: its items, and the live or related records they need. */
  const readWindowRows = Effect.fnUntraced(function* (
    threadId: ThreadId,
    thread: Pick<OrchestrationV2ThreadProjection["thread"], "contextForkSource">,
    window: ProjectionWindow,
    decodeItem: DecodeCanonicalItem,
    fields: ReadonlyArray<ProjectionRecordField> | undefined,
  ) {
    const storedTurnItems =
      (fields !== undefined && !fields.includes("turnItems")) ||
      (window.suppressLocal === true && thread.contextForkSource != null)
        ? []
        : yield* readWindow(threadId, window, decodeItem);
    const cohortJson = (field: string) =>
      JSON.stringify(
        storedTurnItems.flatMap((payload) => {
          const value = nullableStringField(payload, field);
          return value === null ? [] : [value];
        }),
      );
    const cohortRunIds = cohortJson("runId");
    const cohortNodeIds =
      fields !== undefined &&
      fields.every((field) => field === "runs" || field === "attempts" || field === "turnItems")
        ? cohortJson("nodeId")
        : encodeIdList(
            (yield* sql<{ readonly node_id: string }>`
            WITH RECURSIVE retained(node_id) AS (
              SELECT value FROM json_each(${cohortJson("nodeId")})
              UNION
              SELECT node_id FROM orchestration_v2_projection_nodes AS live
                ${LIVE_NODES_INDEX}
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
                AND NOT ${todoListOfSettledRun(sql`live`)}
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId} AND run_id IN (
                SELECT value FROM json_each(${cohortRunIds})
                UNION ALL SELECT ${window.requiredRunId ?? null}
              )
              UNION
              SELECT ${displayJsonField("payload_json", "$.rootNodeId")} FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND (
                status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null})
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('idle','pending','starting','running','waiting','paused')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION
              SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
              INNER JOIN retained ON parent.node_id = retained.node_id
              WHERE parent.thread_id = ${threadId} AND parent.parent_node_id IS NOT NULL
            )
            -- Sort IDs before fetching bodies, so large payloads never enter
            -- SQLite's temporary sort. The node read restores this order by key.
            SELECT retained.node_id
            FROM retained
            LEFT JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.node_id AND node.thread_id = ${threadId}
            WHERE retained.node_id IS NOT NULL
            ORDER BY COALESCE(node.started_at, ''), retained.node_id ASC
          `).map((row) => row.node_id),
          );
    const cohortProviderThreadIds = cohortJson("providerThreadId");
    const cohortProviderTurnIds = cohortJson("providerTurnId");
    const cohortMessageIds = cohortJson("messageId");
    const cohortPlanIds = cohortJson("planId");
    const cohortHandoffIds = cohortJson("contextHandoffId");
    // A newer completion must keep an older active list from resurfacing after paging.
    const [latestTodoList] =
      fields !== undefined &&
      !fields.some((field) => field === "plans" || field === "runs" || field === "providerThreads")
        ? []
        : yield* sql<{
            readonly plan_id: string;
            readonly run_id: string;
            readonly provider_thread_id: string | null;
            readonly last_plan_id: string;
          }>`
                WITH latest_owner AS MATERIALIZED (
                  SELECT plan.plan_id, owner.run_id, owner.provider_thread_id
                  FROM orchestration_v2_projection_plans AS plan
                  INNER JOIN orchestration_v2_projection_runs AS owner
                    ON owner.thread_id = plan.thread_id AND owner.run_id = plan.run_id
                  WHERE plan.thread_id = ${threadId}
                    AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                  ORDER BY owner.ordinal DESC, plan.plan_id DESC
                  LIMIT 1
                )
                SELECT COALESCE(CASE WHEN EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_plans
                  WHERE thread_id = ${threadId} AND run_id = owner.run_id
                    AND kind = 'todo_list' AND status <> 'superseded'
                    AND plan_id <> owner.plan_id
                ) THEN (
                  -- Plan UUIDs cannot order replacements within a run.
                  SELECT plan.plan_id
                  FROM orchestration_v2_projection_turn_items AS item
                  CROSS JOIN orchestration_v2_projection_plans AS plan
                    ON plan.plan_id = ${displayJsonField("item.payload_json", "$.planId")}
                  WHERE item.run_id = owner.run_id AND item.thread_id = ${threadId}
                    AND item.type = 'todo_list'
                    AND plan.run_id = owner.run_id AND plan.thread_id = ${threadId}
                    AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                  ORDER BY item.ordinal DESC
                  LIMIT 1
                ) END, owner.plan_id) AS plan_id, owner.run_id, owner.provider_thread_id,
                (
                  SELECT MAX(plan_id) FROM orchestration_v2_projection_plans
                  WHERE thread_id = ${threadId} AND run_id = owner.run_id
                ) AS last_plan_id
                FROM latest_owner AS owner
              `;

    const rows = yield* Effect.all([
      fields !== undefined && !fields.includes("runs")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND (status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null}
                ${
                  // Keep the shell's latest run even when its items are outside the newest window.
                  window.anchorItemId === undefined && window.requiredRunId === undefined
                    ? sql`OR run_id = ${presentedShellRunId(sql`${threadId}`)}`
                    : sql``
                }
                -- Queued or cancelled turns must not hide the latest actual session.
                OR run_id = ${latestTodoList?.run_id ?? null}
                OR run_id = (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND provider_thread_id IS NOT NULL
                    AND ${displayJsonField("payload_json", "$.startedAt")} IS NOT NULL
                    AND ${latestTodoList?.plan_id ?? null} IS NOT NULL
                  ORDER BY ordinal DESC
                  LIMIT 1
                ))
            ORDER BY ordinal ASC
          `,
      fields !== undefined && !fields.includes("attempts")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_run_attempts
            -- Separate seeks avoid walking settled attempts. IN deduplicates live cohort members.
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
            )
            ORDER BY run_id ASC, attempt_ordinal ASC
          `,
      fields !== undefined && !fields.includes("nodes")
        ? Effect.succeed([])
        : sql<PayloadRow & { readonly position: number }>`
            -- Keep retained IDs outermost so SQLite looks up each node by its
            -- primary key instead of scanning every historical node in the thread.
            SELECT node.payload_json, retained.key AS position
            FROM json_each(${cohortNodeIds}) AS retained
            CROSS JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.value
            WHERE node.thread_id = ${threadId}
          `.pipe(
            Effect.map((rows) => rows.toSorted((left, right) => left.position - right.position)),
          ),
      fields !== undefined && !fields.includes("subagents")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','idle','running','waiting', 'paused')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `,
      fields !== undefined && !fields.includes("providerSessions")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT DISTINCT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            LEFT JOIN orchestration_v2_projection_provider_threads AS threads
              ON threads.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
              AND (sessions.status IN ('starting','running','waiting')
                OR threads.provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds})))
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `,
      fields !== undefined && !fields.includes("providerThreads")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId} AND status = 'active')
              OR provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds}))
              OR owner_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
              OR (thread_id = ${threadId}
                AND provider_thread_id = ${latestTodoList?.provider_thread_id ?? null})
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `,
      fields !== undefined && !fields.includes("providerTurns")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
              WHERE provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_node_idx
              WHERE node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              AND +thread_id = ${threadId}
            ORDER BY provider_thread_id ASC, ordinal ASC
          `,
      fields !== undefined && !fields.includes("runtimeRequests")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','waiting')
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds})))
            ORDER BY created_at ASC, runtime_request_id ASC
          `,
      fields !== undefined && !fields.includes("messages")
        ? Effect.succeed([])
        : sql<PayloadRow>`
                -- Look the window's messages up by key and the live runs' by run. One filter
                -- over the thread reads every message the thread ever had.
                SELECT payload_json FROM (
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${cohortMessageIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = wanted.value
                  WHERE message.thread_id = ${threadId}
                  UNION
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM orchestration_v2_projection_runs AS run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.run_id = run.run_id
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND message.thread_id = ${threadId}
                )
                ORDER BY created_at ASC, message_id ASC
              `,
      fields !== undefined && !fields.includes("plans")
        ? Effect.succeed([])
        : sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans AS plan
                WHERE plan.thread_id = ${threadId}
                  AND (
                    (plan.status = 'active' AND NOT ${todoListOfSettledRun(sql`plan`)})
                    OR plan.plan_id = ${latestTodoList?.plan_id ?? null}
                    OR plan.plan_id IN (
                      SELECT value FROM json_each(${cohortPlanIds})
                    )
                  )
                -- Keep the selected artifact last within its run for equal-run consumers.
                ORDER BY CASE WHEN plan_id = ${latestTodoList?.plan_id ?? null}
                  THEN ${latestTodoList?.last_plan_id ?? null} ELSE plan_id END ASC,
                  plan_id = ${latestTodoList?.plan_id ?? null} ASC
              `,
      fields !== undefined && !fields.includes("checkpointScopes")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
              AND (run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                -- A repository scope names the run that first used it; every later run's
                -- checkpoints still need its label.
                OR kind = 'manual')
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `,
      fields !== undefined && !fields.includes("contextHandoffs")
        ? Effect.succeed([])
        : sql<PayloadRow>`
                -- Megabytes on a long thread, and projectContextHandoffForWire drops both.
                SELECT json_remove(payload_json, '$.history', '$.delivery') AS payload_json
                FROM orchestration_v2_projection_context_handoffs AS handoff
                WHERE handoff.thread_id = ${threadId}
                  AND (
                    handoff.status IN ('pending', 'ready')
                    OR handoff.context_handoff_id IN (
                      SELECT value FROM json_each(${cohortHandoffIds})
                    )
                  )
                ORDER BY rowid ASC
              `,
      fields !== undefined && !fields.includes("contextTransfers")
        ? Effect.succeed([])
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
            WHERE (source_thread_id = ${threadId} OR target_thread_id = ${threadId})
              AND (status IN ('pending','running','waiting')
                OR target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR ${displayJsonField("payload_json", "$.contextHandoffId")} IN
                  (SELECT value FROM json_each(${cohortHandoffIds})))
            ORDER BY rowid ASC
          `,
    ]);
    return { storedTurnItems, promptRuns: null, rows };
  });

  return { readWindowRows };
};
