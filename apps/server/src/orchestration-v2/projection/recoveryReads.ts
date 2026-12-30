import { threadErrorSummary } from "@hobotnica/shared/orchestrationV2ThreadError";
import { ProviderInstanceId, RunId, type SubagentTokenUsage, ThreadId } from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tokenUsageFromProviderTurn } from "../subagentDiagnostics.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  type HydratedDelegatedTask,
  type PayloadRow,
  type ProjectionLimitRecoveryCandidate,
  type ProjectionRecoveryKind,
  type ProjectionRuntimeRecoveryState,
  type ProjectionStoreV2Shape,
  booleanInt,
  decodeCheckpointScopePayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
  decodeMessagePayload,
  decodeNodePayload,
  decodePlanJson,
  decodeProviderSessionPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeRows,
  decodeRunAttemptPayload,
  decodeRunPayload,
  decodeRuntimeRequestPayload,
  decodeSubagentPayload,
  decodeThreadPayload,
  decodeTurnItemPayload,
  encodeIdList,
  storedTimestamp,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ReadSupport } from "./readSupport.ts";

type Deps = Pick<ProjectionServices, "sql"> &
  Pick<ReadSupport, "LIVE_NODES_INDEX" | "displayJsonField" | "isolateDisplayRow">;

export const makeRecoveryReads = (ctx: Deps) => {
  const { sql, LIVE_NODES_INDEX, displayJsonField, isolateDisplayRow } = ctx;

  const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
    function* (options: Parameters<ProjectionStoreV2Shape["getLimitRecoveryCandidates"]>[0]) {
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly payload_json: string;
        readonly run_id: string;
        readonly completed_at: string | null;
        readonly failure_payload_json: string;
        readonly last_error: string | null;
        readonly next_switch_ms: number | null;
      }>`
          SELECT t.thread_id, t.payload_json, r.run_id, r.completed_at,
            ${displayJsonField("r.payload_json", "$.quotaRecovery.nextEligibleSwitchAt")} AS next_switch_ms,
            item.payload_json AS failure_payload_json,
            (
              SELECT ${displayJsonField("session.payload_json", "$.lastError")}
              -- Keep bindings outermost: one provider instance can hold every session.
              FROM orchestration_v2_projection_provider_session_bindings binding
              CROSS JOIN orchestration_v2_projection_provider_sessions session
                ON session.provider_session_id = binding.provider_session_id
              WHERE binding.thread_id = t.thread_id
                AND session.provider_instance_id = t.provider_instance_id
              ORDER BY session.updated_at DESC, session.provider_session_id DESC
              LIMIT 1
            ) AS last_error
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              INDEXED BY orchestration_v2_projection_runs_last_executed_idx
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND latest.status <> 'rolled_back'
              -- SQLite satisfies this exact predicate from the forced partial index.
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            -- latestExecutedRun: the run that ended last (runRanAfter).
            ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
              latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS ${displayJsonField("r.payload_json", "$.rootNodeId")}
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_valid(r.payload_json)
            -- The sweep runs every scheduler tick. Without this list the latest-run
            -- lookup above sorts every run of every thread, tens of milliseconds
            -- for one long thread; only threads with a usage-limit failure qualify.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              -- Spelled as in turn_items_usage_limit_idx so that partial index serves it.
              WHERE failure.type = 'error' AND failure.status = 'failed'
                AND CASE WHEN json_valid(failure.payload_json) THEN
                  json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
                  ELSE 0 END
            )
            AND t.archived_at IS NULL
            AND ${displayJsonField("t.payload_json", "$.settledOverride")} IS NOT 'settled'
            AND ${displayJsonField("t.payload_json", "$.worktreeCleanupState")} IS NULL
            AND json_valid(item.payload_json)
            AND ${displayJsonField("item.payload_json", "$.failure.class")} = 'usage_limit'
            AND (
              ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} IS NOT 'subagent'
              OR ${displayJsonField("t.payload_json", "$.lineage.parentThreadId")} IS NULL
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads parent
                WHERE parent.thread_id = ${displayJsonField("t.payload_json", "$.lineage.parentThreadId")}
                  AND parent.archived_at IS NULL AND parent.deleted_at IS NULL
                  AND ${displayJsonField("parent.payload_json", "$.settledOverride")} IS NOT 'settled'
              )
            )
            AND (
              ${booleanInt(options.autoSwitch === true)}
              OR (
            ${displayJsonField("item.payload_json", "$.failure.resetAt")} IS NOT NULL
            AND julianday(${displayJsonField("item.payload_json", "$.failure.resetAt")}) > julianday(COALESCE(r.completed_at, ${displayJsonField("t.payload_json", "$.updatedAt")}))
            AND (
              (
                ${displayJsonField("t.payload_json", "$.limitRecovery.runId")} IS r.run_id
                AND ${displayJsonField("t.payload_json", "$.limitRecovery.resetAt")} IS ${displayJsonField("item.payload_json", "$.failure.resetAt")}
                AND ${displayJsonField("t.payload_json", "$.limitRecovery.autoResume")} = 1
                AND julianday(${displayJsonField("item.payload_json", "$.failure.resetAt")}) <= julianday(${DateTime.formatIso(options.now)})
              )
              OR (
                (
                  ${displayJsonField("t.payload_json", "$.limitRecovery.runId")} IS NOT r.run_id
                  OR ${displayJsonField("t.payload_json", "$.limitRecovery.resetAt")} IS NOT ${displayJsonField("item.payload_json", "$.failure.resetAt")}
                )
                AND ${booleanInt(options.autoResume)}
              )
            )
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
          ORDER BY t.thread_id
        `;
      const candidates: Array<ProjectionLimitRecoveryCandidate> = [];
      for (const row of rows) {
        // One undecodable thread must not hide the others' limits.
        const decoded = yield* Effect.all([
          decodeThreadPayload(row.payload_json),
          decodeTurnItemPayload(row.failure_payload_json),
        ]).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Skipped an unreadable thread during usage-limit recovery", {
              threadId: row.thread_id,
              cause,
            }),
          ),
          Effect.option,
        );
        if (Option.isNone(decoded)) continue;
        const [thread, item] = decoded.value;
        const summary = threadErrorSummary(
          item.type === "error" ? item.failure : null,
          row.last_error,
        );
        if (summary.lastErrorClass !== "usage_limit") continue;
        candidates.push({
          id: thread.id,
          status: "failed",
          lastErrorClass: summary.lastErrorClass,
          usageLimitResetAt: summary.usageLimitResetAt,
          latestRunId: RunId.make(row.run_id),
          latestRunCompletedAt: storedTimestamp(row.completed_at),
          updatedAt: thread.updatedAt,
          ...(options.autoSwitch === true
            ? {
                modelSelection: thread.modelSelection,
                ...(thread.quotaSelectionRevision === undefined
                  ? {}
                  : { selectionRevision: thread.quotaSelectionRevision }),
                ...(row.next_switch_ms === null
                  ? {}
                  : { nextEligibleSwitchAt: row.next_switch_ms }),
              }
            : {}),
          archivedAt: thread.archivedAt,
          settledOverride: thread.settledOverride,
          pendingRuntimeRequest: null,
          limitRecovery: thread.limitRecovery ?? null,
        });
      }
      return candidates;
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  // Derived from stored failed runs at read time and never stored itself: it blocks nothing.
  const getUsageLimitObservations = Effect.fn("ProjectionStore.getUsageLimitObservations")(
    function* (now: DateTime.Utc) {
      const resetAt = displayJsonField("item.payload_json", "$.failure.resetAt");
      const model = displayJsonField("r.payload_json", "$.modelSelection.model");
      const rows = yield* sql<{
        readonly provider_instance_id: string;
        readonly model: string;
        readonly limited_until: string;
      }>`
        SELECT r.provider_instance_id,
          ${model} AS model,
          strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(${resetAt}))) AS limited_until
        FROM orchestration_v2_projection_turn_items item
          INDEXED BY orchestration_v2_projection_turn_items_usage_limit_idx
        JOIN orchestration_v2_projection_runs r ON r.run_id = item.run_id
        WHERE item.type = 'error' AND item.status = 'failed'
          -- Spelled as the partial index's own WHERE, which the index hint requires.
          AND CASE WHEN json_valid(item.payload_json) THEN
            json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            ELSE 0 END
          AND r.status = 'failed'
          AND item.node_id IS ${displayJsonField("r.payload_json", "$.rootNodeId")}
          AND r.provider_instance_id IS NOT NULL
          AND ${model} IS NOT NULL
          -- Only the run's latest root error counts, ordered as latestRootProviderFailure reads it.
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items later
            WHERE later.thread_id = item.thread_id AND later.run_id = item.run_id
              AND later.type = 'error' AND later.status = 'failed'
              AND later.node_id IS item.node_id
              AND (later.updated_at > item.updated_at
                OR (later.updated_at = item.updated_at AND later.ordinal > item.ordinal)
                OR (later.updated_at = item.updated_at AND later.ordinal = item.ordinal
                  AND later.turn_item_id > item.turn_item_id))
          )
          -- A reset must still be ahead, and later than the run it failed (NULL completed_at drops out).
          AND julianday(${resetAt}) > julianday(${DateTime.formatIso(now)})
          AND julianday(${resetAt}) > julianday(r.completed_at)
        GROUP BY r.provider_instance_id, ${model}
      `;
      return rows.flatMap((row) => {
        const limitedUntil = storedTimestamp(row.limited_until);
        return limitedUntil === null
          ? []
          : [
              {
                providerInstanceId: ProviderInstanceId.make(row.provider_instance_id),
                model: row.model,
                limitedUntil: DateTime.formatIso(limitedUntil),
              },
            ];
      });
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getLimitRecoveryWakeAt = Effect.fn("ProjectionStore.getLimitRecoveryWakeAt")(
    function* (now: DateTime.Utc, autoSwitch = true) {
      const nowIso = DateTime.formatIso(now);
      const rows = yield* sql<{ readonly reset_ms: number | null }>`
          SELECT
            MIN(CASE WHEN julianday(reset_at) > julianday(${nowIso})
              THEN (julianday(reset_at) - 2440587.5) * 86400000 END) AS reset_ms
          FROM (
            SELECT ${displayJsonField("payload_json", "$.limitRecovery.resetAt")} AS reset_at
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND ${displayJsonField("payload_json", "$.worktreeCleanupState")} IS NULL
              AND ${displayJsonField("payload_json", "$.limitRecovery.autoResume")} = 1
          )
        `;
      const wakes = [rows[0]?.reset_ms].filter((value): value is number => value != null);
      if (autoSwitch) {
        const nowMs = DateTime.toEpochMillis(now);
        const candidates = yield* getLimitRecoveryCandidates({
          now,
          autoSwitch,
          autoResume: false,
        });
        for (const candidate of candidates) {
          const next = candidate.nextEligibleSwitchAt ?? 0;
          if (next > nowMs) wakes.push(next);
        }
      }
      return wakes.length === 0 ? null : Math.round(Math.min(...wakes));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
    function* (
      kind: ProjectionRecoveryKind,
      projects?: {
        readonly include?: ReadonlyArray<string>;
        readonly exclude?: ReadonlyArray<string>;
      },
    ) {
      // The planner uses the partial recovery index only where a query repeats its own WHERE.
      const IN_RUNS_RECOVERY_INDEX = sql.literal(
        "status IN ('queued', 'preparing', 'starting', 'running', 'waiting')",
      );
      const candidates = (() => {
        switch (kind) {
          case "queued-runs":
            return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued' AND ${IN_RUNS_RECOVERY_INDEX}
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS active
                    WHERE active.thread_id = orchestration_v2_projection_runs.thread_id
                      AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                  )
              `;
          case "queued-pause-wakes":
            return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued' AND ${IN_RUNS_RECOVERY_INDEX}
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.userMessageId') GLOB 'message:delegated-task-pause:*'
                    ELSE 0 END
              `;
          case "unread-steers":
            return sql`
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                WHERE item.status = 'pending'
                  -- Spelled as the partial index's own WHERE, which the planner requires.
                  AND item.status IN ('pending', 'running', 'waiting')
                  AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                  AND (
                    (item.type = 'user_message'
                      AND CASE WHEN json_valid(item.payload_json)
                        THEN json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
                        ELSE 0 END)
                    OR (item.type = 'notification'
                      AND CASE WHEN json_valid(run.payload_json)
                        THEN json_extract(run.payload_json, '$.startedAt') IS NOT NULL
                        ELSE 0 END)
                  )
              `;
          case "delegated-completions":
            return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE CASE WHEN json_valid(payload_json)
                  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                  ELSE 0 END
              `;
          case "subagent-results":
            return sql`
                SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
                WHERE CASE WHEN json_valid(child.payload_json) THEN
                  json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
                  AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
                  ELSE 0 END
                  AND (EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents AS task
                    WHERE task.child_thread_id = child.thread_id AND task.origin = 'app_owned'
                      AND task.status = 'paused'
                  ) OR EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS requested
                    JOIN orchestration_v2_projection_subagents AS task
                      ON task.subagent_id = CASE WHEN json_valid(requested.payload_json)
                        THEN json_extract(requested.payload_json, '$.delegatedTaskId') END
                    WHERE requested.thread_id = child.thread_id
                      AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                      AND task.child_thread_id = child.thread_id
                      AND CASE WHEN json_valid(task.payload_json)
                        THEN json_extract(task.payload_json, '$.origin') = 'app_owned'
                          AND json_extract(task.payload_json, '$.result') IS NULL
                        ELSE 0 END
                  ) OR (
                    -- The original task still waits for the latest unheld work.
                    (SELECT status FROM orchestration_v2_projection_runs
                     WHERE thread_id = child.thread_id
                       AND NOT (status = 'queued' AND CASE WHEN json_valid(payload_json)
                         THEN json_extract(payload_json, '$.queueHeld') IS 1
                         ELSE 0 END)
                     ORDER BY ordinal DESC LIMIT 1
                    ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                    AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_context_transfers
                    WHERE source_thread_id = child.thread_id
                      AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                      AND type = 'subagent_result'
                  )))
              `;
          case "restart-continuations":
            return sql`
                SELECT thread_id FROM (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_sessions AS sessions
                  JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                    ON bindings.provider_session_id = sessions.provider_session_id
                  WHERE sessions.status NOT IN ('stopped', 'error')
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_provider_sessions AS sessions
                  WHERE status NOT IN ('stopped', 'error') AND thread_id IS NOT NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                      WHERE bindings.provider_session_id = sessions.provider_session_id
                    )
                )
                -- A live session alone continues nothing: restartContinuationRun
                -- also needs an active provider thread or open background work.
                WHERE thread_id IN (
                  SELECT thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE status = 'active'
                    OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_turn_items
                  WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND status IN ('pending', 'running', 'waiting')
                )
                UNION
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'starting' AND ${IN_RUNS_RECOVERY_INDEX}
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
                    ELSE 0 END
              `;
          case "runtime":
            return sql`
                WITH pending_provider_threads AS MATERIALIZED (
                  SELECT provider_thread_id, thread_id, owner_node_id
                  FROM orchestration_v2_projection_provider_threads
                  WHERE status = 'active'
                    OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                )
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status IN ('preparing', 'starting', 'running', 'waiting')
                  AND ${IN_RUNS_RECOVERY_INDEX}
                UNION
                -- A held queue already went through recovery; rereading it on
                -- every boot costs a projection read per held thread.
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued' AND ${IN_RUNS_RECOVERY_INDEX}
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
                    ELSE 1 END
                UNION
                SELECT thread_id FROM orchestration_v2_projection_runtime_requests
                WHERE status = 'pending'
                UNION
                -- One bound thread stops a session; the other arms select the
                -- bound threads with work, so idle threads on a shared session stay out.
                SELECT (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_session_bindings AS bindings
                  JOIN orchestration_v2_projection_threads AS threads
                    ON threads.thread_id = bindings.thread_id
                  WHERE bindings.provider_session_id = sessions.provider_session_id
                    AND threads.deleted_at IS NULL
                  ORDER BY bindings.thread_id LIMIT 1
                )
                FROM orchestration_v2_projection_provider_sessions AS sessions
                WHERE sessions.status NOT IN ('stopped', 'error')
                  OR (sessions.status = 'error' AND CASE WHEN json_valid(sessions.payload_json)
                    THEN json_array_length(sessions.payload_json, '$.extensionStatuses') > 0
                    ELSE 0 END)
                UNION
                -- A detach drops the binding but keeps the session's status.
                SELECT sessions.thread_id
                FROM orchestration_v2_projection_provider_sessions AS sessions
                WHERE sessions.status NOT IN ('stopped', 'error')
                  AND sessions.thread_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                    WHERE bindings.provider_session_id = sessions.provider_session_id
                  )
                UNION
                SELECT thread_id FROM pending_provider_threads
                UNION
                SELECT nodes.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_nodes AS nodes
                  ON nodes.node_id = pending_provider_threads.owner_node_id
                UNION
                SELECT subagents.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
                -- A delegated task's provider thread belongs to its child thread.
                WHERE subagents.origin = 'provider_native'
                UNION
                SELECT subagents.child_thread_id FROM orchestration_v2_projection_subagents AS subagents
                WHERE subagents.child_thread_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_nodes AS node
                      ${LIVE_NODES_INDEX}
                    WHERE node.thread_id = subagents.child_thread_id
                      AND node.status IN ('pending', 'starting', 'running', 'waiting')
                      AND node.run_id IS NULL
                      AND node.kind = 'root_turn'
                  )
                UNION
                -- No native subagent outlives the provider process that ran it.
                SELECT thread_id FROM orchestration_v2_projection_subagents
                WHERE origin = 'provider_native'
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT thread_id FROM orchestration_v2_effect_outbox
                WHERE status IN ('pending', 'running')
              `;
        }
      })();
      const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND thread_id IN (${candidates})
            ${projects?.include === undefined ? sql`` : sql`AND project_id IN (SELECT value FROM json_each(${encodeIdList(projects.include)}))`}
            ${projects?.exclude === undefined ? sql`` : sql`AND project_id NOT IN (SELECT value FROM json_each(${encodeIdList(projects.exclude)}))`}
            ${kind === "queued-runs" ? sql`AND archived_at IS NULL` : sql``}
          ORDER BY updated_at ASC, thread_id ASC
        `;
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getUnreadableThreadIds = Effect.fn("ProjectionStore.getUnreadableThreadIds")(
    function* () {
      const actualThreadIds = new Set<ThreadId>();
      const unreadable = new Set<ThreadId>();
      const forkChildren = new Map<ThreadId, Array<ThreadId>>();
      const tables: ReadonlyArray<{
        readonly name: string;
        readonly id: string;
        readonly decode: (
          payload: string,
          entityId: string,
        ) => Effect.Effect<unknown, Schema.SchemaError>;
      }> = [
        {
          name: "threads",
          id: "thread_id",
          decode: (payload: string, entityId: string) =>
            decodeThreadPayload(payload).pipe(
              Effect.tap((thread) =>
                Effect.sync(() => {
                  if (thread.forkedFrom?.type !== "run") return;
                  const sourceId = thread.forkedFrom.threadId;
                  const children = forkChildren.get(sourceId) ?? [];
                  children.push(ThreadId.make(entityId));
                  forkChildren.set(sourceId, children);
                }),
              ),
            ),
        },
        { name: "runs", id: "run_id", decode: (payload) => decodeRunPayload(payload) },
        {
          name: "run_attempts",
          id: "attempt_id",
          decode: (payload) => decodeRunAttemptPayload(payload),
        },
        { name: "nodes", id: "node_id", decode: (payload) => decodeNodePayload(payload) },
        {
          name: "subagents",
          id: "subagent_id",
          decode: (payload) => decodeSubagentPayload(payload),
        },
        {
          name: "provider_sessions",
          id: "provider_session_id",
          decode: (payload) => decodeProviderSessionPayload(payload),
        },
        {
          name: "provider_threads",
          id: "provider_thread_id",
          decode: (payload) => decodeProviderThreadPayload(payload),
        },
        {
          name: "provider_turns",
          id: "provider_turn_id",
          decode: (payload) => decodeProviderTurnPayload(payload),
        },
        {
          name: "runtime_requests",
          id: "runtime_request_id",
          decode: (payload) => decodeRuntimeRequestPayload(payload),
        },
        {
          name: "messages",
          id: "message_id",
          decode: (payload) => decodeMessagePayload(payload),
        },
        { name: "plans", id: "plan_id", decode: (payload) => decodePlanJson(payload) },
        {
          name: "turn_items",
          id: "turn_item_id",
          decode: (payload) => decodeTurnItemPayload(payload),
        },
        {
          name: "checkpoint_scopes",
          id: "scope_id",
          decode: (payload) => decodeCheckpointScopePayload(payload),
        },
        {
          name: "context_handoffs",
          id: "context_handoff_id",
          decode: (payload) => decodeContextHandoffPayload(payload),
        },
        {
          name: "context_transfers",
          id: "context_transfer_id",
          decode: (payload) => decodeContextTransferPayload(payload),
        },
      ];
      const pageSize = 500;
      for (const table of tables) {
        let afterRowId = 0;
        while (true) {
          const rows = yield* sql<{
            readonly row_id: number;
            readonly entity_id: string;
            readonly thread_id: string | null;
            readonly target_thread_id: string | null;
            readonly payload_json: string;
          }>`
              SELECT rowid AS row_id, ${sql(table.id)} AS entity_id,
                ${sql(table.name === "context_transfers" ? "source_thread_id" : "thread_id")} AS thread_id,
                ${table.name === "context_transfers" ? sql`target_thread_id` : sql`NULL`} AS target_thread_id,
                payload_json
              FROM ${sql(`orchestration_v2_projection_${table.name}`)}
              WHERE rowid > ${afterRowId}
              ORDER BY rowid ASC LIMIT ${pageSize}
            `;
          for (const row of rows) {
            if (table.name === "threads") actualThreadIds.add(ThreadId.make(row.entity_id));
            const decoded = yield* Effect.exit(
              Effect.suspend(() => table.decode(row.payload_json, row.entity_id)),
            );
            if (decoded._tag === "Success") continue;
            if (table.name === "provider_sessions") {
              const bindings = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
                  WHERE provider_session_id = ${row.entity_id}
                `;
              for (const binding of bindings) unreadable.add(ThreadId.make(binding.thread_id));
            } else {
              if (row.thread_id !== null) unreadable.add(ThreadId.make(row.thread_id));
              if (row.target_thread_id !== null)
                unreadable.add(ThreadId.make(row.target_thread_id));
            }
            if (table.name === "provider_threads") {
              const owners = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_nodes
                  WHERE node_id = (
                    SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${row.entity_id}
                  )
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_subagents
                  WHERE provider_thread_id = ${row.entity_id}
                `;
              for (const owner of owners) unreadable.add(ThreadId.make(owner.thread_id));
            }
          }
          if (rows.length < pageSize) break;
          afterRowId = rows[rows.length - 1]!.row_id;
          yield* Effect.yieldNow;
        }
      }
      const pending = [
        ...unreadable,
        ...[...forkChildren.keys()].filter((sourceId) => !actualThreadIds.has(sourceId)),
      ];
      for (let index = 0; index < pending.length; index += 1) {
        for (const childId of forkChildren.get(pending[index]!) ?? []) {
          if (unreadable.has(childId)) continue;
          unreadable.add(childId);
          pending.push(childId);
        }
      }
      return [...unreadable].filter((threadId) => actualThreadIds.has(threadId)).sort();
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getRuntimeRecoveryProjection: ProjectionStoreV2Shape["getRuntimeRecoveryProjection"] =
    Effect.fn("ProjectionStore.getRuntimeRecoveryProjection")(
      function* (threadId) {
        const threadRows = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `;
        if (threadRows[0] === undefined) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        const thread = yield* decodeThreadPayload(threadRows[0].payload_json);
        // One worker round trip and one SQLite snapshot; decisions still read after the prior commit.
        const queries = {
          runs: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs AS run
              WHERE run.thread_id = ${threadId}
                AND (
                  run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  OR run.run_id = (
                    SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
                    WHERE latest.thread_id = ${threadId}
                    ORDER BY latest.ordinal DESC LIMIT 1
                  )
                  -- Retain the latest ended run for each provider thread with lost
                  -- background work, including owners used before a handoff. An
                  -- unfinished run is read above and may prove never started.
                  OR run.run_id IN (
                    SELECT (
                      SELECT ended.run_id FROM orchestration_v2_projection_runs AS ended
                      WHERE ended.thread_id = ${threadId}
                        AND ended.provider_thread_id = roster.provider_thread_id
                        AND ended.status NOT IN (
                          'queued', 'preparing', 'starting', 'running', 'waiting', 'rolled_back'
                        )
                        -- A run that never started (see neverStarted) owns no work. A
                        -- malformed row is read, so its decode isolates this thread.
                        AND NOT CASE WHEN json_valid(ended.payload_json)
                          THEN json_type(ended.payload_json, '$.startedAt') = 'null'
                            AND json_type(ended.payload_json, '$.restartContinuationOfRunId') IS NULL
                          ELSE 0 END
                      ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC,
                        ended.ordinal DESC
                      LIMIT 1
                    )
                    FROM orchestration_v2_projection_provider_threads AS roster
                    WHERE roster.thread_id = ${threadId}
                      AND CASE WHEN json_valid(roster.payload_json)
                        THEN json_array_length(roster.payload_json, '$.pendingBackgroundTasks') > 0
                        ELSE 0 END
                  )
                  OR run.run_id IN (
                    SELECT item.run_id FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                      AND item.run_id IS NOT NULL
                  )
                )
              ORDER BY run.ordinal ASC
            `,
          attempts: sql<PayloadRow>`
              SELECT attempt.payload_json
              FROM orchestration_v2_projection_run_attempts AS attempt
              WHERE attempt.thread_id = ${threadId}
                AND attempt.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
              ORDER BY attempt.run_id ASC, attempt.attempt_ordinal ASC
            `,
          nodes: sql<PayloadRow>`
              SELECT node.payload_json FROM orchestration_v2_projection_nodes AS node
                ${LIVE_NODES_INDEX}
              WHERE node.thread_id = ${threadId}
                AND node.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  (node.run_id IS NULL AND node.kind = 'root_turn')
                  OR node.node_id IN (
                    SELECT node_id FROM orchestration_v2_projection_runtime_requests
                    WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
                  )
                  OR node.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT item.node_id FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.subagentId') END
                    FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT subagent_id FROM orchestration_v2_projection_subagents
                    WHERE thread_id = ${threadId} AND origin = 'provider_native'
                      AND status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
            `,
          subagents: sql<PayloadRow>`
              SELECT subagent.payload_json FROM orchestration_v2_projection_subagents AS subagent
              WHERE subagent.thread_id = ${threadId}
                AND subagent.status IN ('pending', 'starting', 'running', 'waiting', 'paused')
                AND (
                  subagent.origin = 'provider_native'
                  OR subagent.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR subagent.subagent_id IN (
                    SELECT CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.subagentId') END
                    FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(subagent.started_at, ''), subagent.subagent_id ASC
            `,
          providerSessions: sql<PayloadRow>`
              SELECT session.payload_json
              FROM orchestration_v2_projection_provider_sessions AS session
              WHERE (
                  session.provider_session_id IN (
                    SELECT binding.provider_session_id
                    FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.thread_id = ${threadId}
                  )
                  AND (
                    session.status NOT IN ('stopped', 'error')
                    OR (session.status = 'error' AND CASE WHEN json_valid(session.payload_json)
                      THEN json_array_length(session.payload_json, '$.extensionStatuses') > 0
                      ELSE 0 END)
                    OR session.provider_session_id IN (
                      SELECT provider_thread.provider_session_id
                      FROM orchestration_v2_projection_provider_threads AS provider_thread
                      WHERE provider_thread.provider_thread_id IN (
                        SELECT run.provider_thread_id
                        FROM orchestration_v2_projection_runs AS run
                        WHERE run.thread_id = ${threadId}
                          AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                    )
                  )
                )
                -- This thread detached it, which keeps its status. Its process
                -- did not outlive the server either, so recovery stops it.
                OR (
                  session.thread_id = ${threadId}
                  AND session.status NOT IN ('stopped', 'error')
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.provider_session_id = session.provider_session_id
                  )
                )
              ORDER BY session.updated_at ASC, session.provider_session_id ASC
            `,
          providerThreads: sql<PayloadRow>`
              SELECT provider_thread.payload_json
              FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.provider_thread_id IN (
                  SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE thread_id = ${threadId}
                  UNION
                  -- Start with non-null owners; a thread can have a large settled node history.
                  SELECT owned.provider_thread_id
                  FROM orchestration_v2_projection_provider_threads AS owned
                    INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                  CROSS JOIN orchestration_v2_projection_nodes AS owner
                    ON owner.node_id = owned.owner_node_id
                  WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
                  UNION
                  SELECT provider_thread_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
                    AND origin = 'provider_native'
                )
                AND (
                  provider_thread.status = 'active'
                  OR CASE WHEN json_valid(provider_thread.payload_json)
                    THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${threadId}
                      AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR provider_thread.provider_thread_id IN (
                    SELECT item.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  -- A native subagent's item names its own provider thread; the
                  -- run that waits on it (see awaitingProviderThreadId) is woken.
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
                    JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
            `,
          providerTurns: sql<PayloadRow>`
              SELECT provider_turn.payload_json
              FROM orchestration_v2_projection_provider_turns AS provider_turn
              WHERE provider_turn.thread_id = ${threadId}
                AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  provider_turn.run_attempt_id IN (
                    SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                    WHERE thread_id = ${threadId}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                  )
                  OR (
                    provider_turn.run_attempt_id IS NULL
                    AND provider_turn.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
            `,
          runtimeRequests: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status = 'pending'
              ORDER BY created_at ASC, runtime_request_id ASC
            `,
          // CROSS JOIN keeps empty run cohorts out of message history; the run index bounds each lookup.
          messages: sql<PayloadRow>`
              SELECT message.payload_json FROM orchestration_v2_projection_runs AS message_run
              CROSS JOIN orchestration_v2_projection_messages AS message
                INDEXED BY orchestration_v2_projection_messages_run_idx ON message.run_id = message_run.run_id
              WHERE message_run.thread_id = ${threadId}
                AND message_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND message.thread_id = ${threadId} AND message.streaming = 1
              ORDER BY message.created_at ASC, message.message_id ASC
            `,
          turnItems: sql<PayloadRow>`
              SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
              WHERE item.thread_id = ${threadId}
                AND item.status IN ('pending', 'running', 'waiting')
                AND (
                  item.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  OR (
                    item.type = 'user_input_request'
                    AND CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.requestId') IN (
                        SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
                        WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
                      )
                      ELSE 1 END
                  )
                  OR (
                    item.run_id IS NULL
                    AND item.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY item.ordinal ASC, item.turn_item_id ASC
            `,
        };
        const sections = Object.entries(queries).map(
          ([section, query]) => sql`
              SELECT ${section} AS section, payload_json, row_number() OVER () AS position
              FROM (${query})
            `,
        );
        const rows = yield* sql<PayloadRow & { readonly section: string }>`
            ${sql.join(" UNION ALL ", false)(sections)}
            ORDER BY section, position
          `;
        const readRows = (section: keyof typeof queries) =>
          rows.filter((row) => row.section === section);
        const [
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(readRows("runs")),
          decodeRows(decodeRunAttemptPayload, threadId)(readRows("attempts")),
          decodeRows(decodeNodePayload, threadId)(readRows("nodes")),
          decodeRows(decodeSubagentPayload, threadId)(readRows("subagents")),
          decodeRows(decodeProviderSessionPayload, threadId)(readRows("providerSessions")),
          decodeRows(decodeProviderThreadPayload, threadId)(readRows("providerThreads")),
          decodeRows(decodeProviderTurnPayload, threadId)(readRows("providerTurns")),
          decodeRows(decodeRuntimeRequestPayload, threadId)(readRows("runtimeRequests")),
          decodeRows(decodeMessagePayload, threadId)(readRows("messages")),
          decodeRows(decodeTurnItemPayload, threadId)(readRows("turnItems")),
        ]);
        return {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        } satisfies ProjectionRuntimeRecoveryState;
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        ),
    );

  const hydrateDelegatedTaskRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<{
      readonly payload_json: string;
      readonly thread_id: string;
      readonly child_thread_id: string;
      readonly child_payload_json: string;
    }>,
    record: string,
  ) {
    if (rows.length === 0) return [] as ReadonlyArray<HydratedDelegatedTask>;
    const decoded = (yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const subagent = yield* isolateDisplayRow(decodeSubagentPayload(row.payload_json), {
          threadId: ThreadId.make(row.thread_id),
          record,
        });
        if (subagent === null) return null;
        const childThread = yield* isolateDisplayRow(decodeThreadPayload(row.child_payload_json), {
          threadId: ThreadId.make(row.child_thread_id),
          record: `${record} child thread`,
        });
        if (childThread === null) return null;
        return { subagent, childThread };
      }),
    )).filter((entry) => entry !== null);
    if (decoded.length === 0) return [] as ReadonlyArray<HydratedDelegatedTask>;
    const encodedChildIds = encodeIdList([
      ...new Set(decoded.map((entry) => entry.childThread.id)),
    ]);
    const [itemRows, turnRows] = yield* Effect.all([
      sql<{
        readonly thread_id: string;
        readonly tool_count: number;
        readonly latest_updated_at: string | null;
      }>`
        SELECT
          thread_id,
          SUM(
            CASE
              WHEN type IN ('file_change', 'command_execution', 'file_search', 'web_search', 'dynamic_tool')
              THEN 1
              ELSE 0
            END
          ) AS tool_count,
          MAX(updated_at) AS latest_updated_at
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id IN (SELECT value FROM json_each(${encodedChildIds}))
        GROUP BY thread_id
      `,
      sql<{ readonly thread_id: string; readonly payload_json: string }>`
        WITH ranked AS (
          SELECT
            rowid AS row_id,
            ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC, rowid DESC) AS rn
          FROM orchestration_v2_projection_provider_turns
          WHERE thread_id IN (SELECT value FROM json_each(${encodedChildIds}))
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
        )
        SELECT latest.thread_id, latest.payload_json
        FROM ranked
        JOIN orchestration_v2_projection_provider_turns latest ON latest.rowid = ranked.row_id
        WHERE ranked.rn = 1
      `,
    ]);
    const itemStatsByThread = new Map(
      itemRows.map((row) => [
        row.thread_id,
        {
          toolCallCount: Number(row.tool_count ?? 0),
          latestItemMs:
            row.latest_updated_at === null
              ? null
              : Option.getOrNull(
                  Option.map(DateTime.make(row.latest_updated_at), DateTime.toEpochMillis),
                ),
        },
      ]),
    );
    const tokenUsageByThread = new Map<string, SubagentTokenUsage>();
    for (const row of turnRows) {
      const turn = yield* decodeProviderTurnPayload(row.payload_json).pipe(
        Effect.orElseSucceed(() => null),
      );
      const usage = turn === null ? null : tokenUsageFromProviderTurn(turn);
      if (usage !== null) tokenUsageByThread.set(row.thread_id, usage);
    }
    return decoded.map(({ subagent, childThread }): HydratedDelegatedTask => {
      const stats = itemStatsByThread.get(childThread.id);
      const lastActivityAtMs = Math.max(
        DateTime.toEpochMillis(subagent.updatedAt),
        DateTime.toEpochMillis(childThread.updatedAt),
        stats?.latestItemMs ?? 0,
      );
      return {
        subagent,
        childThread,
        toolCallCount: stats?.toolCallCount ?? 0,
        tokenUsage: tokenUsageByThread.get(childThread.id) ?? null,
        lastActivityAtMs,
      };
    });
  });

  const listPausedDelegatedTasks = Effect.fn("ProjectionStore.listPausedDelegatedTasks")(
    function* () {
      const rows = yield* sql<PayloadRow & { readonly thread_id: string }>`
        SELECT task.payload_json, task.thread_id
        FROM orchestration_v2_projection_subagents task
        JOIN orchestration_v2_projection_threads parent ON parent.thread_id = task.thread_id
        JOIN orchestration_v2_projection_threads child ON child.thread_id = task.child_thread_id
        WHERE task.origin = 'app_owned' AND task.status = 'paused'
          AND parent.deleted_at IS NULL AND child.deleted_at IS NULL
      `;
      return (yield* Effect.forEach(rows, (row) =>
        isolateDisplayRow(decodeSubagentPayload(row.payload_json), {
          threadId: ThreadId.make(row.thread_id),
          record: "paused delegated task",
        }),
      )).filter((task) => task !== null);
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const listOpenDelegatedTasks = Effect.fn("ProjectionStore.listOpenDelegatedTasks")(
    function* () {
      const rows = yield* sql<
        PayloadRow & {
          readonly thread_id: string;
          readonly child_thread_id: string;
          readonly child_payload_json: string;
        }
      >`
        SELECT task.payload_json, task.thread_id, task.child_thread_id, child.payload_json AS child_payload_json
        FROM orchestration_v2_projection_subagents task
        JOIN orchestration_v2_projection_threads parent ON parent.thread_id = task.thread_id
        JOIN orchestration_v2_projection_threads child ON child.thread_id = task.child_thread_id
        WHERE (
            (task.origin = 'app_owned' AND task.status IN ('paused', 'pending', 'running', 'waiting', 'idle'))
            OR (task.origin = 'provider_native' AND task.status IN ('pending', 'running', 'waiting'))
          )
          AND parent.deleted_at IS NULL AND child.deleted_at IS NULL
        ORDER BY COALESCE(task.started_at, task.updated_at) ASC, task.updated_at ASC, task.rowid ASC
      `;
      return yield* hydrateDelegatedTaskRows(rows, "open delegated task");
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const findDelegatedTaskByChildThread = Effect.fn(
    "ProjectionStore.findDelegatedTaskByChildThread",
  )(
    function* (childThreadId: ThreadId) {
      const rows = yield* sql<
        PayloadRow & {
          readonly thread_id: string;
          readonly child_thread_id: string;
          readonly child_payload_json: string;
        }
      >`
        SELECT task.payload_json, task.thread_id, task.child_thread_id, child.payload_json AS child_payload_json
        FROM orchestration_v2_projection_subagents task
        JOIN orchestration_v2_projection_threads parent ON parent.thread_id = task.thread_id
        JOIN orchestration_v2_projection_threads child ON child.thread_id = task.child_thread_id
        WHERE task.child_thread_id = ${childThreadId}
          AND parent.deleted_at IS NULL AND child.deleted_at IS NULL
        ORDER BY COALESCE(task.started_at, task.updated_at) DESC, task.updated_at DESC, task.rowid DESC
        LIMIT 1
      `;
      const hydrated = yield* hydrateDelegatedTaskRows(rows, "delegated task by child thread");
      return hydrated[0] ?? null;
    },
    (effect, childThreadId) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new ProjectionStoreReadError({ threadId: childThreadId, cause }),
        ),
      ),
  );

  return {
    getLimitRecoveryCandidates,
    getUsageLimitObservations,
    getLimitRecoveryWakeAt,
    getRecoveryThreadIds,
    getUnreadableThreadIds,
    getRuntimeRecoveryProjection,
    listPausedDelegatedTasks,
    listOpenDelegatedTasks,
    findDelegatedTaskByChildThread,
  };
};
