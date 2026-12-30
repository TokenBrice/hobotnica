import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  type PayloadRow,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  type ProjectionWindow,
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
  encodeIdList,
  sortMessagesByTurnItemOrder,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import { makeCanonicalItemDecoder } from "./canonicalItems.ts";
import { makeCanonicalFilteredReads } from "./canonicalFilteredReads.ts";
import { makeCanonicalWindowReads } from "./canonicalWindowReads.ts";

type Deps = Pick<ProjectionServices, "sql"> &
  Parameters<typeof makeCanonicalItemDecoder>[0] &
  Parameters<typeof makeCanonicalFilteredReads>[0] &
  Parameters<typeof makeCanonicalWindowReads>[0];

export const makeCanonicalRecords = (ctx: Deps) => {
  const { sql } = ctx;
  const canonicalItemDecoder = makeCanonicalItemDecoder(ctx);
  const { commandTurnItems, readFilteredRows } = makeCanonicalFilteredReads(ctx);
  const { readWindowRows } = makeCanonicalWindowReads(ctx);

  const readCanonicalProjection = Effect.fn("ProjectionStore.readCanonicalProjection")(
    function* (
      threadId: ThreadId,
      window?: ProjectionWindow,
      fields?: ReadonlyArray<ProjectionRecordField>,
      filter?: ProjectionRecordFilter,
      isolateUnreadable = false,
    ) {
      const threadRows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
      const threadRow = threadRows[0];
      if (!threadRow) {
        return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      }
      const thread = yield* decodeThreadPayload(threadRow.payload_json);
      const decodeItem = canonicalItemDecoder(threadId, isolateUnreadable);
      const { storedTurnItems, promptRuns, rows } =
        window === undefined
          ? yield* readFilteredRows(threadId, decodeItem, fields, filter)
          : yield* readWindowRows(threadId, thread, window, decodeItem, fields);
      const [
        runRows,
        attemptRows,
        nodeRows,
        subagentRows,
        providerSessionRows,
        providerThreadRows,
        providerTurnRows,
        runtimeRequestRows,
        messageRows,
        planRows,
        checkpointScopeRows,
        contextHandoffRows,
        contextTransferRows,
      ] = rows;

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
        plans,
        checkpointScopes,
        contextHandoffs,
        contextTransfers,
      ] = yield* Effect.all([
        decodeRows(decodeRunPayload, threadId)(runRows),
        decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
        decodeRows(decodeNodePayload, threadId)(nodeRows),
        decodeRows(decodeSubagentPayload, threadId)(subagentRows),
        decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
        decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
        decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
        decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
        decodeRows(decodeMessagePayload, threadId)(messageRows),
        decodeRows(decodePlanJson, threadId)(planRows),
        decodeRows(decodeCheckpointScopePayload, threadId)(checkpointScopeRows),
        decodeRows(decodeContextHandoffPayload, threadId)(contextHandoffRows),
        decodeRows(decodeContextTransferPayload, threadId)(contextTransferRows),
      ]);
      const turnItems =
        promptRuns === null || (fields !== undefined && !fields.includes("turnItems"))
          ? storedTurnItems
          : yield* commandTurnItems(threadId, runs, promptRuns);
      const messageOrdinals = new Map<string, number>();
      // Only user items can name a user message, so a user-only read needs no assistant items.
      const userOnly = messages.every((message) => message.role === "user");
      // The loaded items already order the messages when they hold every item the lookup reads.
      const loadsEveryItemOf = (type: OrchestrationV2TurnItem["type"]) =>
        window === undefined &&
        promptRuns === null &&
        (fields === undefined || fields.includes("turnItems")) &&
        filter?.turnItemRequestIds === undefined &&
        filter?.turnItemStatuses === undefined &&
        filter?.turnItemRunId === undefined &&
        filter?.turnItemRunIds === undefined &&
        filter?.turnItemNodeIds === undefined &&
        (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(type));
      if (
        fields !== undefined &&
        fields.includes("messages") &&
        messages.length > 1 &&
        !(loadsEveryItemOf("user_message") && (userOnly || loadsEveryItemOf("assistant_message")))
      ) {
        // Broad role reads keep the original query to avoid per-ID lookup overhead.
        const loadedMessageIds =
          filter?.messageIds === undefined &&
          filter?.messageRunIds === undefined &&
          (filter?.messageRoles === undefined ||
            (filter.messageRoles.includes("user") && filter.messageRoles.includes("assistant")))
            ? undefined
            : messages.map((message) => message.id);
        // message_ordinal_idx indexes exactly this expression, type list and json_valid term: changing
        // any, even the IN order, silently drops the index. ProjectionStore.records-reads.test.ts
        // asserts the plan.
        const rows = yield* sql<{ message_id: string; ordinal: number }>`
            SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
            FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
            WHERE thread_id = ${threadId} AND type IN ('user_message', 'assistant_message')
              AND json_valid(payload_json)
              ${loadedMessageIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(loadedMessageIds)}))`}
            GROUP BY json_extract(payload_json, '$.messageId')
          `;
        for (const row of rows) messageOrdinals.set(row.message_id, row.ordinal);
      }
      const orderedMessages = sortMessagesByTurnItemOrder(messages, turnItems, messageOrdinals);
      const projection = {
        thread,
        runs,
        attempts,
        nodes,
        subagents,
        providerSessions,
        providerThreads,
        providerTurns,
        runtimeRequests,
        messages: orderedMessages,
        plans,
        turnItems,
        checkpointScopes,
        contextHandoffs,
        contextTransfers,
        visibleTurnItems: [],
        updatedAt: thread.updatedAt,
      } satisfies OrchestrationV2ThreadProjection;
      return projection;
    },
    (effect, threadId, _window?, _fields?, _filter?, _isolateUnreadable?) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({
                threadId,
                cause,
              }),
        ),
      ),
  );

  return {
    readCanonicalProjection,
  };
};
