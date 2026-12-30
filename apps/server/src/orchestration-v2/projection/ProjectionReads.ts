import { unsentManualContinuationSource } from "@hobotnica/shared/orchestrationV2ManualContinuation";
import {
  RunId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
} from "@hobotnica/provider-core/server/handoffBudget";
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
  HANDOFF_HISTORY_ITEM_TYPES,
  type HandoffHistoryItem,
  type PayloadRow,
  type ProjectionRecords,
  type ProjectionStoreV2Shape,
  compactHandoffItem,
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
  encodeIdList,
  encodeRowIdList,
  inheritsForkConversation,
  toolRowsPastHandoff,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import { makeReadSupport } from "./readSupport.ts";
import { makeWindowReads } from "./windowReads.ts";
import { makeCanonicalRecords } from "./canonicalRecords.ts";
import { makeForkHistoryReads } from "./forkHistoryReads.ts";
import { makeRecoveryReads } from "./recoveryReads.ts";
import { makeControlReads } from "./controlReads.ts";
import { makeSubagentPageReads } from "./subagentPageReads.ts";

const HISTORY_PAGE_KEYS = 1_024;
const HISTORY_PAGE_BYTES = 4 * 1_024 * 1_024;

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
  const { isIdleCompactionMessage, isSilentShellRun, presentedShellRunId } = window;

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
              INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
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
              INDEXED BY orchestration_v2_projection_provider_turns_thread_idx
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

  // Sort keys, never payloads, then load payloads in pages. One transaction keeps rowids stable.
  const visitHistory = Effect.fn("ProjectionStore.visitHistory")(
    function* (
      threadId: ThreadId,
      options: {
        readonly types: "rendered" | "all";
        readonly runIds?: ReadonlyArray<RunId | null> | undefined;
        /** Receives the tool rows too old for a handoff in place of `visit`. */
        readonly leaveUnread?: (item: Exclude<HandoffHistoryItem, OrchestrationV2TurnItem>) => void;
      },
      visit: (item: OrchestrationV2TurnItem) => void,
    ) {
      const { types, runIds, leaveUnread } = options;
      if (types === "all") yield* getThread(threadId);
      if (runIds?.length === 0) return;
      const keys = yield* sql<{
        readonly rowid: number;
        readonly turn_item_id: string;
        readonly run_id: string | null;
        readonly type: string;
        readonly ordinal: number;
        readonly bytes: number;
      }>`
          SELECT rowid, turn_item_id, run_id, type, ordinal, octet_length(payload_json) AS bytes
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            ${types === "all" ? sql`` : sql`AND type IN ${sql.in(HANDOFF_HISTORY_ITEM_TYPES)}`}
            ${runIds === undefined ? sql`` : sql`AND (run_id IN (SELECT value FROM json_each(${encodeIdList(runIds.filter((id) => id !== null))}))${runIds.includes(null) ? sql` OR run_id IS NULL` : sql``})`}
          ORDER BY ${runIds === undefined ? sql`ordinal` : sql`+ordinal`} ASC, turn_item_id ASC
        `;
      const past = leaveUnread === undefined ? undefined : toolRowsPastHandoff(keys);
      for (let start = 0; start < keys.length;) {
        // A larger item gets a page of its own.
        const rowids: Array<number> = [];
        let bytes = 0;
        let end = start;
        for (; end < keys.length && end - start < HISTORY_PAGE_KEYS; end++) {
          const key = keys[end]!;
          if (past?.has(key)) continue;
          if (rowids.length > 0 && bytes + key.bytes > HISTORY_PAGE_BYTES) break;
          bytes += key.bytes;
          rowids.push(key.rowid);
        }
        const rows =
          rowids.length === 0
            ? []
            : yield* sql<PayloadRow & { readonly rowid: number }>`
                SELECT rowid, payload_json FROM orchestration_v2_projection_turn_items
                WHERE rowid IN (SELECT value FROM json_each(${encodeRowIdList(rowids)}))
              `;
        const payloads = new Map(rows.map((row) => [row.rowid, row.payload_json]));
        for (; start < end; start++) {
          const key = keys[start]!;
          if (past?.has(key))
            leaveUnread?.({
              id: TurnItemId.make(key.turn_item_id),
              runId: key.run_id === null ? null : RunId.make(key.run_id),
              ordinal: key.ordinal,
              unread: true,
            });
          else visit(yield* decodeTurnItemPayload(payloads.get(key.rowid)));
        }
      }
    },
    (effect, threadId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const handoffTokenCap = handoffTokenCapConfig.pipe(
    Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
  );

  const readBoundedHistory = Effect.fnUntraced(function* (
    threadId: ThreadId,
    types: "rendered" | "all",
    runIds: ReadonlyArray<RunId | null> | undefined,
  ) {
    const tokenCap = yield* handoffTokenCap;
    const items: Array<HandoffHistoryItem> = [];
    yield* visitHistory(
      threadId,
      { types, runIds, leaveUnread: (item) => items.push(item) },
      (item) => items.push(compactHandoffItem(item, tokenCap)),
    );
    return items;
  });

  const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = (threadId, runIds) =>
    readBoundedHistory(threadId, "rendered", runIds);

  const getBoundedHandoffItems: ProjectionStoreV2Shape["getBoundedHandoffItems"] = (
    threadId,
    runIds,
  ) => readBoundedHistory(threadId, "all", runIds);

  const getHandoffItems: ProjectionStoreV2Shape["getHandoffItems"] = Effect.fnUntraced(
    function* (threadId, runIds) {
      const tokenCap = yield* handoffTokenCap;
      const items: Array<OrchestrationV2TurnItem> = [];
      yield* visitHistory(threadId, { types: "all", runIds }, (item) =>
        items.push(compactHandoffItem(item, tokenCap)),
      );
      return items;
    },
  );

  const sumTurnStartHistory: ProjectionStoreV2Shape["sumTurnStartHistory"] = Effect.fnUntraced(
    function* (threadId, cost) {
      let sum = 0;
      yield* visitHistory(threadId, { types: "rendered" }, (item) => {
        sum += cost(item);
      });
      return sum;
    },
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
    lastExecutedRunWhere: support.lastExecutedRunWhere,
    controlReadError,
    ...forkHistory,
    ...recovery,
    ...control,
    ...subagentPage,
    getTurnStartContext,
    getTurnStartHistory,
    getHandoffItems,
    getBoundedHandoffItems,
    sumTurnStartHistory,
    getThreadProjection,
    getThreadRecords,
    isIdleCompactionMessage,
    isSilentShellRun,
    presentedShellRunId,
  };
};

export type ProjectionReads = ReturnType<typeof makeProjectionReads>;
