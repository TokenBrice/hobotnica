import { unsentManualContinuationSource } from "@hobotnica/shared/orchestrationV2ManualContinuation";
import type { OrchestrationV2ThreadProjection } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { readRunLedger } from "../RunLedger.ts";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "../deferredCommandMessage.ts";
import {
  ProjectionStoreReadError,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  type PayloadRow,
  type ProjectionRecords,
  type ProjectionStoreV2Shape,
  decodeCheckpointScopePayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
  decodeMessagePayload,
  decodeNodePayload,
  decodeProviderSessionPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeRows,
  decodeRunAttemptPayload,
  decodeRunPayload,
  decodeSubagentPayload,
  decodeTurnItemPayload,
  inheritsForkConversation,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import { makeReadSupport } from "./readSupport.ts";
import { makeWindowReads } from "./windowReads.ts";
import { makeCanonicalRecords } from "./canonicalRecords.ts";
import { makeForkHistoryReads } from "./forkHistoryReads.ts";
import { makeRecoveryReads } from "./recoveryReads.ts";
import { makeControlReads } from "./controlReads.ts";
import { makeSubagentPageReads } from "./subagentPageReads.ts";

/** Projection record, recovery and control reads. */
export const makeProjectionReads = (ctx: ProjectionServices) => {
  const { sql } = ctx;
  const support = makeReadSupport(ctx);
  const window = makeWindowReads({ sql, ...support });
  const canonical = makeCanonicalRecords({ sql, ...support, ...window });
  const { controlReadError } = support;
  const { readCanonicalProjection } = canonical;

  const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (threadId, fields, filter) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const projection: OrchestrationV2ThreadProjection = yield* readCanonicalProjection(
            threadId,
            undefined,
            fields,
            filter,
          );
          const selected = fields.some(
            (field) => field === "runLedger" || field === "waveRunLedgers",
          )
            ? { ...projection, ...(yield* readRunLedger(sql, threadId, filter?.waveLedgerLimit)) }
            : projection;
          return Object.fromEntries([
            ["thread", projection.thread],
            ...fields.map((field) => [field, selected[field]]),
          ]) as ProjectionRecords<(typeof fields)[number]>;
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const forkHistory = makeForkHistoryReads({
    sql,
    ...support,
    ...window,
    ...canonical,
    getThreadRecords,
  });
  const recovery = makeRecoveryReads({ sql, ...support });
  const control = makeControlReads({ sql, ...support, getThreadRecords });
  const subagentPage = makeSubagentPageReads({ sql, ...support });
  const { getThread } = control;
  const { readProjection } = forkHistory;

  const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* getThread(threadId);
          const runs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} ORDER BY ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
          const attempts = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} ORDER BY run_id ASC, attempt_ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunAttemptPayload, threadId)));
          const nodes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_nodes
              -- Look up the root node by key, not every node in the thread.
              INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
              WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));
          // Only the completed provider-native ones are routed. A long thread holds thousands of delegated ones.
          const subagents = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'completed' ORDER BY subagent_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
          const providerThreads = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)));
          const providerTurns = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} ORDER BY provider_thread_id ASC, ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderTurnPayload, threadId)));
          const checkpointScopes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId)));
          const contextHandoffs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_handoffs
              WHERE thread_id = ${threadId} ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId)));
          // The fork into this thread and the transfers its handoffs came from, not the thousands of delegated results.
          const contextTransfers = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_transfers
              WHERE (target_thread_id = ${threadId} AND type = 'fork')
                OR context_transfer_id IN (
                  SELECT json_extract(payload_json, '$.transferId')
                  FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
                )
              ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId)));
          const turnItems = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_turn_items
              -- Look up one run's items by key, not by walking the thread's whole history in ordinal order.
              INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
              WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
          const providerSessions = yield* sql<PayloadRow>`
              SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
              INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                ON bindings.provider_session_id = sessions.provider_session_id
              WHERE bindings.thread_id = ${threadId}
              ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId)));
          const run = runs.find((source) => source.id === runId);
          const unsentSource = unsentManualContinuationSource(run, {
            runs,
            attempts,
            providerTurns,
          });
          const messageIds = [run, unsentSource].flatMap((source) =>
            source === undefined ? [] : [source.userMessageId],
          );
          // Earlier slash command turns defer context too; isSlashCommandMessage narrows the match.
          const messages = yield* sql<PayloadRow>`
              SELECT payload_json FROM (
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND message_id IN ${sql.in(messageIds)}
                UNION
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
              ) ORDER BY created_at ASC, message_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
          const conversation = yield* sql<{ present: number }>`
              SELECT EXISTS(
                SELECT 1 FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND role = 'user'
                    AND (lower(trim(json_extract(payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) <> '/compact'
                      OR json_array_length(payload_json, '$.attachments') > 0)
              ) AS present
            `;
          return {
            hasConversation:
              conversation[0]?.present === 1 ||
              inheritsForkConversation({ thread, contextTransfers, contextHandoffs }),
            thread,
            runs,
            attempts,
            nodes,
            subagents,
            providerSessions,
            providerThreads,
            providerTurns,
            messages,
            checkpointScopes,
            contextHandoffs,
            contextTransfers,
            turnItems,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = Effect.fn(
    "ProjectionStore.getTurnStartHistory",
  )(
    function* (threadId, runIds) {
      const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type IN ('user_message','assistant_message','command_execution','error',
              'run_interrupt_result','file_change','proposed_plan','subagent','todo_list','compaction','dynamic_tool')
            AND ${runIds === undefined ? sql`1` : sql`run_id IN ${sql.in(runIds)}`}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
      return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
    },
    (effect, threadId, _runIds) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  const getThreadProjection: ProjectionStoreV2Shape["getThreadProjection"] = (threadId) =>
    sql
      .withTransaction(readProjection(threadId, new Set()))
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  return {
    displayJsonField: support.displayJsonField,
    isolateDisplayRow: support.isolateDisplayRow,
    CONVERSATION_INDEX_EXCLUDED_TYPES: support.CONVERSATION_INDEX_EXCLUDED_TYPES,
    readProjection,
    getLimitRecoveryCandidates: recovery.getLimitRecoveryCandidates,
    getLimitRecoveryWakeAt: recovery.getLimitRecoveryWakeAt,
    getRecoveryThreadIds: recovery.getRecoveryThreadIds,
    getUnreadableThreadIds: recovery.getUnreadableThreadIds,
    getTurnStartContext,
    getTurnStartHistory,
    getThreadProjection,
    getRuntimeRecoveryProjection: recovery.getRuntimeRecoveryProjection,
    getThread,
    findThread: control.findThread,
    controlReadError,
    getPendingNativeUserInputs: control.getPendingNativeUserInputs,
    getPlan: control.getPlan,
    hasUnpairedRunInterruptRequest: control.hasUnpairedRunInterruptRequest,
    getSubagentStatuses: control.getSubagentStatuses,
    hasRunInterruptRequest: control.hasRunInterruptRequest,
    isNodeStored: control.isNodeStored,
    getRuntimeRequest: control.getRuntimeRequest,
    getProviderControlContext: control.getProviderControlContext,
    getRunningTurnContext: control.getRunningTurnContext,
    getThreadProviderContext: control.getThreadProviderContext,
    getRuntimeResponseContext: control.getRuntimeResponseContext,
    getCheckpointContext: control.getCheckpointContext,
    getRunMessage: control.getRunMessage,
    getDelegatedChildControls: control.getDelegatedChildControls,
    getRun: control.getRun,
    canStartQueuedRun: control.canStartQueuedRun,
    getHeldQueuedRuns: control.getHeldQueuedRuns,
    getMessageCount: control.getMessageCount,
    getTranscriptByteFloor: control.getTranscriptByteFloor,
    listPausedDelegatedTasks: recovery.listPausedDelegatedTasks,
    getRunCount: control.getRunCount,
    getSubagentCount: subagentPage.getSubagentCount,
    listThreadSubagentsPage: subagentPage.listThreadSubagentsPage,
    listAppOwnedChildThreadIds: control.listAppOwnedChildThreadIds,
    hasPendingDelegatedCompletion: control.hasPendingDelegatedCompletion,
    getNextTurnItemOrdinal: control.getNextTurnItemOrdinal,
    getTurnItem: control.getTurnItem,
    getThreadAttachmentIds: forkHistory.getThreadAttachmentIds,
    getMessagesById: control.getMessagesById,
    getForkSourceRunIds: forkHistory.getForkSourceRunIds,
    getThreadRecords,
    delegatedHistoryIndex: forkHistory.delegatedHistoryIndex,
    readDelegatedTimelineIndex: forkHistory.readDelegatedTimelineIndex,
    timelinePayload: forkHistory.timelinePayload,
    hydrateDelegatedRows: forkHistory.hydrateDelegatedRows,
    isIdleCompactionMessage: window.isIdleCompactionMessage,
    isSilentShellRun: window.isSilentShellRun,
    presentedShellRunId: window.presentedShellRunId,
  };
};

export type ProjectionReads = ReturnType<typeof makeProjectionReads>;
