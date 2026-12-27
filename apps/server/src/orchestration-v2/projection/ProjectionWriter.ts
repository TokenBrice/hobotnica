import {
  applyOrchestrationV2ThreadVisit,
  isOrchestrationV2WorkActive,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import { applyThreadPullRequestLinkUpdate } from "../../sourceControl/threadPullRequests.ts";
import { isQueuedProviderThreadPlaceholder } from "@hobotnica/contracts";
import { backgroundWorkNeedsUserAction } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import type * as Statement from "effect/sql/Statement";
import {
  extractActivitySearchText,
  extractSubagentSearchText,
  isSearchSubagent,
  readSearchSubagent,
  reconcileSubagentSearch,
} from "../extendedSearchIndex.ts";
import { readableSearchText } from "../messageSearchIndex.ts";
import { ProjectionStoreApplyEventError } from "./errors.ts";
import {
  type PayloadRow,
  type ProjectionStoreV2Shape,
  ProviderBatchProjectionState,
  attributePendingBackgroundTasks,
  booleanInt,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeThreadPayload,
  encodeCheckpointScopePayload,
  encodeContextHandoffPayload,
  encodeContextTransferPayload,
  encodeForkRunIds,
  encodeMessagePayload,
  encodeNodePayload,
  encodePayloadTimestamp,
  encodePlanPayload,
  encodeProviderSessionPayload,
  encodeProviderThreadPayload,
  encodeProviderTurnPayload,
  encodeRestartCancelledBackgroundWork,
  encodeRunAttemptPayload,
  encodeRunOutput,
  encodeRunPayload,
  encodeRuntimeRequestPayload,
  encodeSubagentPayload,
  encodeThreadPayload,
  encodeThreadUpdatedAt,
  encodeTurnItemPayload,
  encodeWorkspaceArtifact,
  encodeWorktreeCleanupState,
  isInlineWorkOutput,
  normalizeLegacyRollback,
  nullableStringField,
  parseEncodedPayload,
  stringField,
  upsertProjectionRow,
  upsertProviderTurn,
  upsertStreamedProjectionRow,
  writeThreadTouches,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import type { ProjectionTimeline } from "./ProjectionTimeline.ts";
import type { ProjectionShell } from "./ProjectionShell.ts";

type ProjectionWriterDeps = ProjectionServices &
  ProjectionReads &
  ProjectionTimeline &
  ProjectionShell;

/** Applies committed domain events to the projection tables. */
export const makeProjectionWriter = (ctx: ProjectionWriterDeps) => {
  const { getThread, sql, timelineIndexes, wakeGroups } = ctx;
  // Only a hint for choosing the narrower SET list. Concurrent or rolled-back writes can make it
  // stale, so the upsert's guard still checks the stored row.
  let lastItem: Pick<OrchestrationV2TurnItem, "id" | "status"> | undefined;

  const keepRecordedRunField = (payload: Statement.Fragment, path: string) => sql`
      CASE
        WHEN json_type(excluded.payload_json, ${path}) IS NULL
          AND json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
        THEN json_set(
          ${payload},
          ${path},
          orchestration_v2_projection_runs.payload_json -> ${path}
        )
        ELSE ${payload}
      END
    `;
  // Only a submission sets the output; a lifecycle write carries it as it was when read.
  const keepRecordedRunFieldAlways = (payload: Statement.Fragment, path: string) => sql`
      CASE
        WHEN json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
        THEN json_set(
          ${payload},
          ${path},
          orchestration_v2_projection_runs.payload_json -> ${path}
        )
        ELSE ${payload}
      END
    `;

  const apply: ProjectionStoreV2Shape["apply"] =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(
      function* (event) {
        for (const [key, cached] of timelineIndexes) {
          if (cached.index.threadIds.includes(event.threadId)) timelineIndexes.delete(key);
        }
        const batch = yield* ProviderBatchProjectionState;
        // These rewrite the thread row from what they read, so a deferred bump must land first.
        const rewrittenThreadId = event.type.startsWith("thread.")
          ? event.threadId
          : event.type === "provider-thread.updated"
            ? event.payload.appThreadId
            : null;
        const deferredUpdatedAt =
          rewrittenThreadId === null ? undefined : batch?.threadTouches.get(rewrittenThreadId);
        if (batch !== undefined && rewrittenThreadId !== null && deferredUpdatedAt !== undefined) {
          batch.threadTouches.delete(rewrittenThreadId);
          yield* writeThreadTouches(sql, new Map([[rewrittenThreadId, deferredUpdatedAt]]));
        }
        yield* wakeGroups.apply(event);
        switch (event.type) {
          case "thread.worktree-cleanup.updated": {
            const state = yield* encodeWorktreeCleanupState(event.payload.worktreeCleanupState);
            yield* sql`
                UPDATE orchestration_v2_projection_threads
                SET payload_json = json_set(payload_json, '$.worktreeCleanupState',
                  json(${state}))
                WHERE thread_id = ${event.threadId}
              `;
            break;
          }
          case "run.workspace-artifact.updated": {
            const workspace = yield* encodeWorkspaceArtifact(event.payload.workspace);
            yield* sql`
                UPDATE orchestration_v2_projection_runs
                SET payload_json = json_set(payload_json, '$.workspace',
                  json(${workspace}))
                WHERE thread_id = ${event.threadId} AND run_id = ${event.payload.runId}
                  AND json_type(payload_json, '$.workspace') IS NULL
              `;
            break;
          }
          case "thread.pull-request-link-updated": {
            const thread = yield* getThread(event.threadId);
            yield* apply({
              ...event,
              type: "thread.pull-request-synced",
              payload: applyThreadPullRequestLinkUpdate(thread, event.payload),
            });
            break;
          }
          case "thread.visit-recorded": {
            const thread = yield* getThread(event.threadId);
            yield* apply({
              ...event,
              type: "thread.visited",
              payload: applyOrchestrationV2ThreadVisit(thread, event.payload),
            });
            break;
          }
          case "thread.created":
          case "thread.deleted":
          case "thread.settled":
          case "thread.unsettled":
          case "thread.snoozed":
          case "thread.unsnoozed":
          case "thread.auto-settle-set":
          case "thread.pinned":
          case "thread.unpinned":
          case "thread.pin-reordered":
          case "thread.active-reordered":
          case "thread.tags-updated":
          case "thread.visited":
          case "thread.marked-unread":
          case "thread.metadata-updated":
          case "thread.pull-request-synced":
          case "thread.issue-synced":
          case "thread.runtime-mode-updated":
          case "thread.interaction-mode-updated":
          case "thread.model-selection-updated":
          case "thread.provider-switched":
          case "thread.guest-share-updated": {
            const wasSubagent = yield* readSearchSubagent(sql, event.payload.id);
            const subagent = isSearchSubagent(event.payload);
            const payloadJson = yield* encodeThreadPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_threads",
              "thread_id",
              {
                thread_id: event.payload.id,
                project_id: event.payload.projectId,
                title: event.payload.title,
                provider_instance_id: event.payload.providerInstanceId,
                created_at: stringField(payload, "createdAt"),
                updated_at: stringField(payload, "updatedAt"),
                archived_at: nullableStringField(payload, "archivedAt"),
                deleted_at: nullableStringField(payload, "deletedAt"),
                payload_json: payloadJson,
              },
              {
                payload_json: sql`json_patch(json_remove(excluded.payload_json, '$.worktreeCleanupState'), CASE
                      WHEN json_type(orchestration_v2_projection_threads.payload_json, '$.worktreeCleanupState') IS NULL
                      THEN '{}'
                      ELSE json_object('worktreeCleanupState',
                        orchestration_v2_projection_threads.payload_json -> '$.worktreeCleanupState')
                    END)`,
              },
            );
            if (wasSubagent !== subagent) {
              yield* reconcileSubagentSearch(sql, event.payload.id, subagent);
            }
            // EventSink applies committed events serially; retries retain the original membership.
            const fork =
              event.payload.contextForkSource ??
              (event.payload.forkedFrom?.type === "run" ? event.payload.forkedFrom : null);
            if (event.type === "thread.created" && fork !== null) {
              yield* sql`
                  UPDATE orchestration_v2_projection_threads
                  SET fork_run_ids_json = ${
                    event.forkSourceRunIds !== undefined || event.payload.contextForkSource != null
                      ? yield* encodeForkRunIds(event.forkSourceRunIds ?? [])
                      : sql`(
                    SELECT json_group_array(run_id)
                    FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${fork.threadId}
                      AND ordinal <= (
                        SELECT ordinal FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${fork.threadId} AND run_id = ${fork.runId}
                      )
                      AND status <> 'rolled_back'
                  )`
                  }
                  WHERE thread_id = ${event.threadId} AND fork_run_ids_json IS NULL
                `;
            }
            break;
          }
          case "run.created":
          case "run.updated": {
            const payloadJson = yield* encodeRunPayload(normalizeLegacyRollback(event.payload));
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_runs",
              "run_id",
              {
                run_id: event.payload.id,
                thread_id: event.payload.threadId,
                ordinal: event.payload.ordinal,
                provider: event.payload.providerInstanceId,
                provider_instance_id: event.payload.providerInstanceId,
                provider_thread_id: event.payload.providerThreadId,
                status: event.payload.status,
                requested_at: stringField(payload, "requestedAt"),
                completed_at: nullableStringField(payload, "completedAt"),
                rolled_back_at: nullableStringField(payload, "rolledBackAt"),
                payload_json: payloadJson,
              },
              {
                rolled_back_at: sql`coalesce(orchestration_v2_projection_runs.rolled_back_at, excluded.rolled_back_at)`,
                payload_json: keepRecordedRunFieldAlways(
                  keepRecordedRunFieldAlways(
                    keepRecordedRunFieldAlways(
                      keepRecordedRunField(
                        keepRecordedRunField(
                          keepRecordedRunField(sql`excluded.payload_json`, "$.delegatedCompletion"),
                          "$.restartCancelledBackgroundWork",
                        ),
                        "$.explicitQueue",
                      ),
                      "$.output",
                    ),
                    "$.rolledBackAt",
                  ),
                  "$.workspace",
                ),
              },
            );
            break;
          }
          case "run.background-work-cancelled": {
            // Only this field changes, so a concurrent lifecycle write is never regressed.
            const workJson = yield* encodeRestartCancelledBackgroundWork(
              event.payload.restartCancelledBackgroundWork,
            );
            yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(
                payload_json,
                '$.restartCancelledBackgroundWork',
                json(${workJson})
              )
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `;
            break;
          }
          case "run.output-submitted": {
            // Only this field changes, so a concurrent lifecycle write is never regressed.
            const outputJson = yield* encodeRunOutput(event.payload.output);
            yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(payload_json, '$.output', json(${outputJson}))
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `;
            break;
          }
          case "run-attempt.created":
          case "run-attempt.updated": {
            const payloadJson = yield* encodeRunAttemptPayload(event.payload);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_run_attempts",
              "attempt_id",
              {
                attempt_id: event.payload.id,
                thread_id: event.threadId,
                run_id: event.payload.runId,
                attempt_ordinal: event.payload.attemptOrdinal,
                root_node_id: event.payload.rootNodeId,
                provider: event.payload.providerInstanceId,
                provider_instance_id: event.payload.providerInstanceId,
                provider_thread_id: event.payload.providerThreadId,
                provider_turn_id: event.payload.providerTurnId,
                status: event.payload.status,
                payload_json: payloadJson,
              },
            );
            break;
          }
          case "node.updated": {
            const payloadJson = yield* encodeNodePayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertStreamedProjectionRow(
              sql,
              "orchestration_v2_projection_nodes",
              "node_id",
              {
                node_id: event.payload.id,
                thread_id: event.payload.threadId,
                run_id: event.payload.runId,
                parent_node_id: event.payload.parentNodeId,
                root_node_id: event.payload.rootNodeId,
                kind: event.payload.kind,
                status: event.payload.status,
                provider_thread_id: event.payload.providerThreadId,
                provider_turn_id: event.payload.providerTurnId,
                started_at: nullableStringField(payload, "startedAt"),
                completed_at: nullableStringField(payload, "completedAt"),
                payload_json: payloadJson,
              },
              [
                "status",
                "provider_thread_id",
                "provider_turn_id",
                "started_at",
                "completed_at",
                "payload_json",
              ],
            );
            batch?.nodeReads.set(event.payload.id, payloadJson);
            break;
          }
          case "delegated_task.paused":
          case "subagent.updated": {
            const payloadJson = yield* encodeSubagentPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_subagents",
              "subagent_id",
              {
                subagent_id: event.payload.id,
                thread_id: event.payload.threadId,
                run_id: event.payload.runId,
                parent_node_id: event.payload.parentNodeId,
                provider: event.payload.providerInstanceId,
                driver: event.payload.driver,
                provider_instance_id: event.payload.providerInstanceId,
                provider_thread_id: event.payload.providerThreadId,
                child_thread_id: event.payload.childThreadId,
                origin: event.payload.origin,
                status: event.payload.workState ?? event.payload.status,
                started_at: nullableStringField(payload, "startedAt"),
                completed_at: nullableStringField(payload, "completedAt"),
                updated_at: stringField(payload, "updatedAt"),
                completion_delivery_state: event.payload.completionDelivery?.state ?? null,
                payload_json: payloadJson,
              },
              {
                completion_delivery_state: sql`COALESCE(
                      excluded.completion_delivery_state,
                      orchestration_v2_projection_subagents.completion_delivery_state
                    )`,
                payload_json: sql`CASE
                      WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
                        AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS NOT NULL
                      THEN json_set(
                        excluded.payload_json,
                        '$.completionDelivery',
                        json_extract(
                          orchestration_v2_projection_subagents.payload_json,
                          '$.completionDelivery'
                        )
                      )
                      ELSE excluded.payload_json
                    END`,
              },
            );
            break;
          }
          case "provider-session.attached":
          case "provider-session.updated": {
            const payloadJson = yield* encodeProviderSessionPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_provider_sessions",
              "provider_session_id",
              {
                provider_session_id: event.payload.id,
                thread_id: event.threadId,
                provider: event.payload.providerInstanceId,
                driver: event.payload.driver,
                provider_instance_id: event.payload.providerInstanceId,
                status: event.payload.status,
                updated_at: stringField(payload, "updatedAt"),
                payload_json: payloadJson,
              },
            );
            if (event.type === "provider-session.attached") {
              yield* sql`
                INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
                  provider_session_id,
                  thread_id
                )
                VALUES (${event.payload.id}, ${event.threadId})
              `;
            }
            break;
          }
          case "provider-session.detached": {
            yield* sql`
              DELETE FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id = ${event.payload.providerSessionId}
                AND thread_id = ${event.threadId}
            `;
            break;
          }
          case "provider-thread.updated": {
            const tasks = event.payload.pendingBackgroundTasks ?? [];
            const existingRows =
              tasks.some((task) => task.runId === undefined) || backgroundWorkNeedsUserAction(tasks)
                ? yield* sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${event.payload.id}
                    LIMIT 1
                  `
                : [];
            const existing = existingRows[0];
            const payloadJson = yield* encodeProviderThreadPayload(
              attributePendingBackgroundTasks(
                event.payload,
                existing === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(existing.payload_json),
                event.runId,
                event.occurredAt,
              ),
            );
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_provider_threads",
              "provider_thread_id",
              {
                provider_thread_id: event.payload.id,
                thread_id: event.payload.appThreadId,
                owner_node_id: event.payload.ownerNodeId,
                provider: event.payload.providerInstanceId,
                driver: event.payload.driver,
                provider_instance_id: event.payload.providerInstanceId,
                provider_session_id: event.payload.providerSessionId,
                status: event.payload.status,
                first_run_ordinal: event.payload.firstRunOrdinal,
                last_run_ordinal: event.payload.lastRunOrdinal,
                updated_at: stringField(payload, "updatedAt"),
                payload_json: payloadJson,
              },
            );
            if (
              event.payload.appThreadId !== null &&
              !isQueuedProviderThreadPlaceholder(event.payload)
            ) {
              const threadRows = yield* sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ${event.payload.appThreadId}
                LIMIT 1
              `;
              const threadRow = threadRows[0];
              if (threadRow !== undefined) {
                const thread = yield* decodeThreadPayload(threadRow.payload_json);
                const updatedThread = {
                  ...thread,
                  activeProviderThreadId: event.payload.id,
                  updatedAt: event.payload.updatedAt,
                };
                const updatedThreadPayloadJson = yield* encodeThreadPayload(updatedThread);
                yield* sql`
                  UPDATE orchestration_v2_projection_threads
                  SET
                    updated_at = ${stringField(parseEncodedPayload(updatedThreadPayloadJson), "updatedAt")},
                    payload_json = ${updatedThreadPayloadJson}
                  WHERE thread_id = ${event.payload.appThreadId}
                `;
              }
            }
            break;
          }
          case "provider-turn.updated": {
            const existingRows =
              event.payload.tokenUsage === undefined
                ? yield* sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_turns
                    WHERE provider_turn_id = ${event.payload.id}
                    LIMIT 1
                  `
                : [];
            const existing = existingRows[0];
            const providerTurn =
              existing === undefined
                ? event.payload
                : upsertProviderTurn(
                    [yield* decodeProviderTurnPayload(existing.payload_json)],
                    event.payload,
                  )[0]!;
            const payloadJson = yield* encodeProviderTurnPayload(providerTurn);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_provider_turns",
              "provider_turn_id",
              {
                provider_turn_id: event.payload.id,
                thread_id: event.threadId,
                provider_thread_id: providerTurn.providerThreadId,
                node_id: providerTurn.nodeId,
                run_attempt_id: providerTurn.runAttemptId,
                ordinal: providerTurn.ordinal,
                status: providerTurn.status,
                started_at: nullableStringField(payload, "startedAt"),
                completed_at: nullableStringField(payload, "completedAt"),
                payload_json: payloadJson,
              },
              {
                payload_json: sql`CASE
                      WHEN json_type(orchestration_v2_projection_provider_turns.payload_json, '$.turnTokenUsage') = 'object'
                        AND (json_type(excluded.payload_json, '$.turnTokenUsage') IS NULL
                          OR (json_extract(orchestration_v2_projection_provider_turns.payload_json, '$.turnTokenUsage.usageStatus') = 'complete'
                            AND json_extract(excluded.payload_json, '$.turnTokenUsage.usageStatus') <> 'complete')
                          OR (json_extract(orchestration_v2_projection_provider_turns.payload_json, '$.turnTokenUsage.usageStatus') = 'partial'
                            AND json_extract(excluded.payload_json, '$.turnTokenUsage.usageStatus') = 'unavailable'))
                        THEN json_set(excluded.payload_json, '$.turnTokenUsage',
                          json_extract(orchestration_v2_projection_provider_turns.payload_json, '$.turnTokenUsage'))
                      ELSE excluded.payload_json
                    END`,
              },
            );
            break;
          }
          case "runtime-request.updated": {
            const payloadJson = yield* encodeRuntimeRequestPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_runtime_requests",
              "runtime_request_id",
              {
                runtime_request_id: event.payload.id,
                thread_id: event.threadId,
                node_id: event.payload.nodeId,
                provider_turn_id: event.payload.providerTurnId,
                kind: event.payload.kind,
                status: event.payload.status,
                created_at: stringField(payload, "createdAt"),
                payload_json: payloadJson,
              },
            );
            break;
          }
          case "message.updated": {
            const subagent =
              !event.payload.streaming && (yield* readSearchSubagent(sql, event.payload.threadId));
            const payloadJson = yield* encodeMessagePayload(event.payload);
            const createdAt = yield* encodePayloadTimestamp(event.payload.createdAt);
            const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
            const row = {
              message_id: event.payload.id,
              thread_id: event.payload.threadId,
              run_id: event.payload.runId,
              node_id: event.payload.nodeId,
              role: event.payload.role,
              streaming: booleanInt(event.payload.streaming),
              created_at: createdAt,
              updated_at: updatedAt,
              payload_json: payloadJson,
              search_text: event.payload.streaming ? null : readableSearchText(event.payload.text),
              subagent_search_text: subagent
                ? extractSubagentSearchText(event.payload, true)
                : null,
            };
            yield* event.payload.streaming
              ? upsertStreamedProjectionRow(
                  sql,
                  "orchestration_v2_projection_messages",
                  "message_id",
                  row,
                  ["updated_at", "payload_json"],
                )
              : upsertProjectionRow(sql, "orchestration_v2_projection_messages", "message_id", row);
            break;
          }
          case "plan.updated": {
            const payloadJson = yield* encodePlanPayload(event.payload);
            yield* upsertProjectionRow(sql, "orchestration_v2_projection_plans", "plan_id", {
              plan_id: event.payload.id,
              thread_id: event.payload.threadId,
              run_id: event.payload.runId,
              node_id: event.payload.nodeId,
              kind: event.payload.kind,
              status: event.payload.status,
              payload_json: payloadJson,
            });
            break;
          }
          case "turn-item.updated": {
            const payloadJson = yield* encodeTurnItemPayload(event.payload);
            const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
            const { id, status } = event.payload;
            // Naming an unchanged status would rewrite every index over it.
            const keepsStatus =
              isOrchestrationV2WorkActive(status) &&
              (lastItem?.id !== id || lastItem.status === status);
            lastItem = { id, status };
            yield* upsertStreamedProjectionRow(
              sql,
              "orchestration_v2_projection_turn_items",
              "turn_item_id",
              {
                turn_item_id: event.payload.id,
                thread_id: event.payload.threadId,
                run_id: event.payload.runId,
                node_id: event.payload.nodeId,
                provider_thread_id: event.payload.providerThreadId,
                provider_turn_id: event.payload.providerTurnId,
                parent_item_id: event.payload.parentItemId,
                ordinal: event.payload.ordinal,
                type: event.payload.type,
                status: event.payload.status,
                updated_at: updatedAt,
                payload_json: payloadJson,
                inline_work_output:
                  event.payload.type === "dynamic_tool" && isInlineWorkOutput(payloadJson) ? 1 : 0,
                extended_search_text: extractActivitySearchText(event.payload),
              },
              [
                ...(keepsStatus ? [] : ["status", "inline_work_output"]),
                "updated_at",
                "payload_json",
                "extended_search_text",
              ],
            );
            break;
          }
          case "checkpoint-scope.created": {
            const payloadJson = yield* encodeCheckpointScopePayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_checkpoint_scopes",
              "scope_id",
              {
                scope_id: event.payload.id,
                thread_id: event.payload.threadId,
                run_id: event.payload.runId,
                node_id: event.payload.nodeId,
                provider_thread_id: event.payload.providerThreadId,
                kind: event.payload.kind,
                ordinal_within_parent: event.payload.ordinalWithinParent,
                created_at: stringField(payload, "createdAt"),
                payload_json: payloadJson,
              },
            );
            break;
          }
          case "context-handoff.updated": {
            const payloadJson = yield* encodeContextHandoffPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_context_handoffs",
              "context_handoff_id",
              {
                context_handoff_id: event.payload.id,
                thread_id: event.payload.threadId,
                target_run_id: event.payload.targetRunId,
                strategy: event.payload.strategy,
                status: event.payload.status,
                updated_at: stringField(payload, "updatedAt"),
                payload_json: payloadJson,
              },
            );
            break;
          }
          case "context-transfer.created":
          case "context-transfer.updated": {
            const payloadJson = yield* encodeContextTransferPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* upsertProjectionRow(
              sql,
              "orchestration_v2_projection_context_transfers",
              "context_transfer_id",
              {
                context_transfer_id: event.payload.id,
                source_thread_id: event.payload.sourceThreadId,
                target_thread_id: event.payload.targetThreadId,
                target_run_id: event.payload.targetRunId,
                type: event.payload.type,
                status: event.payload.status,
                updated_at: stringField(payload, "updatedAt"),
                payload_json: payloadJson,
              },
            );
            break;
          }
        }

        if (
          event.type !== "thread.created" &&
          event.type !== "thread.deleted" &&
          event.type !== "thread.settled" &&
          event.type !== "thread.unsettled" &&
          event.type !== "thread.snoozed" &&
          event.type !== "thread.unsnoozed" &&
          event.type !== "thread.auto-settle-set" &&
          event.type !== "thread.pinned" &&
          event.type !== "thread.unpinned" &&
          event.type !== "thread.pin-reordered" &&
          event.type !== "thread.active-reordered" &&
          event.type !== "thread.tags-updated" &&
          event.type !== "thread.visited" &&
          event.type !== "thread.visit-recorded" &&
          event.type !== "thread.marked-unread" &&
          event.type !== "thread.metadata-updated" &&
          event.type !== "thread.pull-request-synced" &&
          event.type !== "thread.issue-synced" &&
          event.type !== "thread.pull-request-link-updated" &&
          event.type !== "thread.checkpoint-operation.updated" &&
          event.type !== "thread.worktree-cleanup.updated" &&
          event.type !== "run.checkpoint.updated" &&
          event.type !== "run.workspace-artifact.updated" &&
          event.type !== "thread.runtime-mode-updated" &&
          event.type !== "thread.interaction-mode-updated" &&
          event.type !== "thread.model-selection-updated" &&
          event.type !== "thread.provider-switched" &&
          event.type !== "thread.guest-share-updated"
        ) {
          const updatedAt = yield* encodeThreadUpdatedAt(event.occurredAt);
          if (batch !== undefined) batch.threadTouches.set(event.threadId, updatedAt);
          else yield* writeThreadTouches(sql, new Map([[event.threadId, updatedAt]]));
        }
      },
      (effect, event) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectionStoreApplyEventError({
                eventType: event.type,
                cause,
              }),
          ),
        ),
    );

  return { apply };
};

export type ProjectionWriter = ReturnType<typeof makeProjectionWriter>;
