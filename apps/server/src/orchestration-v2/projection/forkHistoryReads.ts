import { readDelegatedForkSegments, sanitizeDelegatedItem } from "../ContextHandoffService.ts";
import { cancelledBeforeStart } from "../RestartBackgroundNote.ts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { TurnItemId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import type * as Statement from "effect/sql/Statement";
import { MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import { threadHtmlRenderAttachmentIds } from "../../attachmentStore.ts";
import { isThreadHistoryUserTurn, THREAD_HISTORY_PAGE_POLICY } from "../threadHistoryPaging.ts";
import {
  ProjectionStoreReadError,
  type ProjectionStoreV2Error,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  type PayloadRow,
  type ProjectionStoreV2Shape,
  type ProjectionWindow,
  type TimelineIndexItem,
  type TimelineIndexRow,
  activeLocalTurnItems,
  buildVisibleTurnItems,
  decodeForkRunIds,
  decodeTurnItemPayload,
  encodeForkRunIds,
  encodeIdList,
  encodeTimelineSources,
  inheritedRunFork,
  inheritedVisibleTurnItemsFromLocalItems,
  isMessageId,
  localVisibleTurnItems,
  parseEncodedPayload,
  renumberVisibleTurnItems,
  withLocalVisibleTurnItems,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ReadSupport } from "./readSupport.ts";
import type { WindowReads } from "./windowReads.ts";
import type { makeCanonicalRecords } from "./canonicalRecords.ts";

type Deps = Pick<ProjectionServices, "sql"> &
  Pick<ReadSupport, "controlReadError" | "displayJsonField"> &
  Pick<WindowReads, "retainedWindowRows"> &
  Pick<ReturnType<typeof makeCanonicalRecords>, "readCanonicalProjection"> &
  Pick<ProjectionStoreV2Shape, "getThreadRecords">;

export const makeForkHistoryReads = (ctx: Deps) => {
  const {
    sql,
    controlReadError,
    displayJsonField,
    retainedWindowRows,
    readCanonicalProjection,
    getThreadRecords,
  } = ctx;

  const readProjection: (
    threadId: ThreadId,
    seenThreadIds: ReadonlySet<ThreadId>,
    window?: ProjectionWindow,
    isolateUnreadable?: boolean,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readProjection",
  )(
    function* (
      threadId: ThreadId,
      seenThreadIds: ReadonlySet<ThreadId>,
      window?: ProjectionWindow,
      isolateUnreadable = false,
    ) {
      const localWindow =
        window?.suppressLocal === true ||
        (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
          ? { ...window, rowLimit: 0, suppressLocal: true, anchorItemId: undefined }
          : window;
      const projection = yield* readCanonicalProjection(
        threadId,
        localWindow,
        window !== undefined && seenThreadIds.size > 0
          ? ["runs", "attempts", "turnItems"]
          : undefined,
        undefined,
        isolateUnreadable,
      );
      if (projection.thread.contextForkSource != null) {
        const { rows } = yield* readDelegatedTimelineIndex(projection.thread);
        const local = localVisibleTurnItems(projection);
        const anchor = window?.historyAnchor;
        const end =
          anchor === undefined || anchor.threadId === threadId
            ? rows.length
            : rows.findIndex(
                (row) =>
                  row.sourceThreadId === anchor.threadId && row.sourceItemId === anchor.itemId,
              ) + 1 || rows.length;
        const remaining =
          window === undefined
            ? end
            : Math.max(0, window.rowLimit - (localWindow?.suppressLocal ? 0 : local.length));
        const from = Math.max(0, end - remaining);
        const inherited = yield* hydrateDelegatedRows(rows.slice(from, end));
        return {
          ...projection,
          visibleTurnItems: renumberVisibleTurnItems([...inherited, ...local], from),
        };
      }
      const forkedFrom = inheritedRunFork(projection.thread);
      if (forkedFrom === null || seenThreadIds.has(forkedFrom.threadId)) {
        return withLocalVisibleTurnItems(projection);
      }

      // Page unanchored local segments fully before inherited turns affect the boundary.
      if (
        window?.userTurnLimit !== undefined &&
        localWindow !== undefined &&
        localWindow.rowLimit > 0 &&
        projection.turnItems.length >= localWindow.rowLimit &&
        !projection.turnItems.some(isThreadHistoryUserTurn)
      ) {
        return withLocalVisibleTurnItems(projection);
      }

      const inheritedRunIds = yield* getForkSourceRunIds(threadId);
      const sourceWindow =
        window === undefined
          ? undefined
          : yield* Effect.gen(function* () {
              const historyAnchor = window.historyAnchor;
              const anchorBelongsToSource = historyAnchor?.threadId === forkedFrom.threadId;
              const forkRunIdsJson = yield* encodeForkRunIds(inheritedRunIds);
              const rows = yield* sql<{ readonly turn_item_id: string }>`
                  WITH fork_boundary AS (
                    SELECT MAX((
                      SELECT item.ordinal
                      FROM orchestration_v2_projection_turn_items AS item
                      WHERE item.run_id = member.value
                      ORDER BY item.ordinal DESC
                      LIMIT 1
                    )) AS ordinal
                    FROM json_each(${forkRunIdsJson}) AS member
                  ), effective_boundary AS (
                    SELECT COALESCE(
                      (SELECT ordinal FROM fork_boundary),
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${forkedFrom.threadId}
                          AND run_id IS NULL
                          AND ${displayJsonField("payload_json", "$.historyOrigin")} = 'v1_import'
                        ORDER BY ordinal DESC, turn_item_id DESC
                        LIMIT 1
                      ),
                      -1
                    ) AS ordinal
                  )
                  SELECT turn_item_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${forkedFrom.threadId}
                    AND ordinal <= COALESCE(
                      (SELECT ordinal FROM effective_boundary),
                      -1
                    )
                    AND (
                      ${anchorBelongsToSource ? 1 : 0} = 0
                      OR ordinal <= COALESCE(
                        (SELECT ordinal FROM orchestration_v2_projection_turn_items
                         WHERE thread_id = ${forkedFrom.threadId}
                           AND turn_item_id = ${historyAnchor?.itemId ?? null}
                         LIMIT 1),
                        (SELECT ordinal FROM effective_boundary),
                        -1
                      )
                    )
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT 1
                `;
              const anchor = rows[0]?.turn_item_id;
              const anchorIsInDescendant =
                historyAnchor !== undefined &&
                historyAnchor.threadId !== threadId &&
                historyAnchor.threadId !== forkedFrom.threadId;
              return {
                rowLimit: window.rowLimit,
                userTurnLimit: window.userTurnLimit,
                deferWork: window.deferWork,
                requiredRunId: forkedFrom.runId,
                forkRunIdsJson,
                suppressLocal: anchor === undefined || anchorIsInDescendant,
                ...(anchor === undefined || anchorIsInDescendant
                  ? {}
                  : { anchorItemId: TurnItemId.make(anchor) }),
                ...(historyAnchor === undefined || historyAnchor.threadId === threadId
                  ? {}
                  : { historyAnchor }),
              };
            });

      // Filled local pages need only the inherited count for cursor positions.
      // Run-forked parents still need the recursive read to include their ancestry.
      if (
        window?.userTurnLimit !== undefined &&
        window.historyAnchor === undefined &&
        seenThreadIds.size === 0 &&
        sourceWindow !== undefined &&
        activeLocalTurnItems(projection).filter((row) => isThreadHistoryUserTurn(row.item))
          .length >= Math.max(window.userTurnLimit, THREAD_HISTORY_PAGE_POLICY.maxUserTurns)
      ) {
        const counted = yield* sql<{
          readonly inherited_rows: number | null;
          readonly delegated: number;
        }>`
            ${yield* retainedWindowRows(forkedFrom.threadId, {
              ...sourceWindow,
              rowLimit: sourceWindow.suppressLocal ? 0 : sourceWindow.rowLimit,
            })}
            SELECT CASE
              WHEN ${displayJsonField("source.payload_json", "$.forkedFrom.type")} = 'run'
              THEN NULL
              WHEN NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                WHERE thread_id = source.thread_id AND run_id = ${forkedFrom.runId}
              ) THEN 0
              ELSE (SELECT COUNT(*) FROM retained)
            END AS inherited_rows,
            ${displayJsonField("source.payload_json", "$.contextForkSource.threadId")} IS NOT NULL AS delegated
            FROM orchestration_v2_projection_threads AS source
            WHERE source.thread_id = ${forkedFrom.threadId}
          `;
        const inheritedRowCount = counted[0]?.inherited_rows ?? null;
        if (inheritedRowCount !== null) {
          const delegatedCount =
            counted[0]?.delegated === 1
              ? (yield* readDelegatedTimelineIndex(
                  (yield* getThreadRecords(forkedFrom.threadId, [])).thread,
                )).rows.length
              : 0;
          return {
            ...projection,
            visibleTurnItems: buildVisibleTurnItems({
              projection,
              sourceProjection: null,
              inheritedRowCount: inheritedRowCount + delegatedCount,
            }),
          };
        }
      }

      const sourceProjection = yield* readProjection(
        forkedFrom.threadId,
        new Set([...seenThreadIds, threadId]),
        sourceWindow,
        isolateUnreadable,
      );
      return {
        ...projection,
        visibleTurnItems: buildVisibleTurnItems({
          projection,
          sourceProjection,
          inheritedRunIds,
        }),
      };
    },
    (effect, threadId, _seenThreadIds, _window?) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      ),
  );

  // A run fork shows its source's history through the fork run without copying it, and every
  // run fork below it shows that history too. Delegated history strips attachment references.
  // Returns the last source run live forks show, with
  // and without `leavingForkId`.
  const lastRunsShownByLiveForks = (threadId: ThreadId, leavingForkId: ThreadId) =>
    sql<{ with_fork: number | null; without_fork: number | null }>`
        WITH RECURSIVE showing(thread_id, deleted_at, through) AS (
          SELECT fork.thread_id, fork.deleted_at, MAX(fork_run.ordinal, COALESCE((
            SELECT MAX(member.ordinal)
            FROM json_each(fork.fork_run_ids_json) AS id
            JOIN orchestration_v2_projection_runs AS member ON member.run_id = id.value
          ), fork_run.ordinal))
          FROM orchestration_v2_projection_context_transfers AS transfer
          JOIN orchestration_v2_projection_threads AS fork
            ON fork.thread_id = transfer.target_thread_id
          JOIN orchestration_v2_projection_runs AS fork_run
            ON fork_run.run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
          WHERE transfer.source_thread_id = ${threadId}
            AND transfer.type = 'fork'
            AND json_extract(transfer.payload_json, '$.mode') IS NOT 'delegated_portable'
            AND fork_run.thread_id = ${threadId}
            AND json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(fork.payload_json, '$.forkedFrom.threadId') = ${threadId}
            AND json_extract(fork.payload_json, '$.lineage.sideChat') IS NOT 1
          UNION
          SELECT child.thread_id, child.deleted_at, showing.through
          FROM showing
          JOIN orchestration_v2_projection_context_transfers AS transfer
            ON transfer.source_thread_id = showing.thread_id AND transfer.type = 'fork'
          JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = transfer.target_thread_id
          WHERE json_extract(transfer.payload_json, '$.mode') IS NOT 'delegated_portable'
            AND json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(child.payload_json, '$.forkedFrom.threadId') = showing.thread_id
            AND json_extract(child.payload_json, '$.lineage.sideChat') IS NOT 1
        )
        SELECT
          MAX(through) AS with_fork,
          MAX(CASE WHEN thread_id <> ${leavingForkId} THEN through END) AS without_fork
        FROM showing
        WHERE deleted_at IS NULL
      `.pipe(Effect.map((rows) => rows[0] ?? { with_fork: null, without_fork: null }));

  // A row with no run predates every run (-1), so any live fork shows it.
  const runOrdinalBetween = (runIdColumn: string, from: number, through: number) => sql`
      COALESCE((
        SELECT run.ordinal FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = ${sql.literal(runIdColumn)}
      ), -1) BETWEEN ${from} AND ${through}
    `;

  const runAttachmentIds = Effect.fn("ProjectionStore.runAttachmentIds")(function* (
    threadId: ThreadId,
    from: number,
    through: number,
  ) {
    const [messages, renders, answerFiles] = yield* Effect.all([
      sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
        AND ${runOrdinalBetween("message.run_id", from, through)}
    `,
      sql<{ payload_json: string }>`
      SELECT item.payload_json
      FROM orchestration_v2_projection_turn_items AS item
      WHERE item.thread_id = ${threadId}
        AND item.type = 'dynamic_tool'
        AND (item.payload_json LIKE '%htmlRender%'
          OR item.payload_json LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}
          OR item.payload_json LIKE '%preview_recording%')
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
      sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_turn_items AS item,
        json_each(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') AS question,
        json_each(question.value) AS attachment
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_input_request'
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
    ]);
    return [
      ...messages.map((row) => row.id),
      ...answerFiles.map((row) => row.id),
      ...threadHtmlRenderAttachmentIds(
        threadId,
        renders.map((row) => {
          const item = parseEncodedPayload(row.payload_json);
          return {
            toolName: typeof item.toolName === "string" ? item.toolName : null,
            output: item.output,
          };
        }),
      ),
    ];
  });

  const unshownRunAttachmentIds = Effect.fn("ProjectionStore.unshownRunAttachmentIds")(function* (
    threadId: ThreadId,
    from: number,
    through: number,
  ) {
    const candidates = yield* runAttachmentIds(threadId, from, through);
    if (from <= -1 || candidates.length === 0) return candidates;
    const retained = new Set(yield* runAttachmentIds(threadId, -1, from - 1));
    return candidates.filter((id) => !retained.has(id));
  });

  // Deleting a fork also frees what its deleted sources kept only for it.
  const getThreadAttachmentIds: ProjectionStoreV2Shape["getThreadAttachmentIds"] = Effect.fn(
    "ProjectionStore.getThreadAttachmentIds",
  )(
    function* (threadId, options) {
      const deletedSources = yield* sql<{ thread_id: ThreadId }>`
          WITH RECURSIVE source(thread_id) AS (
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            WHERE thread.thread_id = ${threadId}
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
            UNION
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            JOIN source USING (thread_id)
            WHERE thread.deleted_at IS NOT NULL
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
          )
          SELECT thread.thread_id
          FROM source
          JOIN orchestration_v2_projection_threads AS thread USING (thread_id)
          WHERE thread.deleted_at IS NOT NULL
        `;
      const afterRun = (ordinal: number | null) => (ordinal === null ? -1 : ordinal + 1);
      const own = yield* lastRunsShownByLiveForks(threadId, threadId);
      const released = yield* Effect.forEach(
        options?.includeShownByLiveFork ? [] : deletedSources,
        ({ thread_id: source }) =>
          lastRunsShownByLiveForks(source, threadId).pipe(
            Effect.flatMap((shown) =>
              shown.with_fork === null
                ? Effect.succeed([])
                : unshownRunAttachmentIds(source, afterRun(shown.without_fork), shown.with_fork),
            ),
          ),
      );
      // A guest's waiting files are pending uploads that no message row holds yet.
      const guestFiles = yield* sql<{ id: string }>`
          SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
          FROM orchestration_v2_projection_threads AS thread,
            json_each(thread.payload_json, '$.guestShare.messages') AS message,
            json_each(message.value, '$.attachments') AS attachment
          WHERE thread.thread_id = ${threadId}
            AND json_extract(message.value, '$.status') = 'pending'
        `;
      return [
        ...new Set([
          ...(yield* unshownRunAttachmentIds(
            threadId,
            options?.includeShownByLiveFork ? -1 : afterRun(own.with_fork),
            Number.MAX_SAFE_INTEGER,
          )),
          ...guestFiles.map((row) => row.id),
          ...released.flat(),
        ]),
      ];
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  const getForkSourceRunIds = Effect.fn("ProjectionStore.getForkSourceRunIds")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<{ readonly run_ids: string }>`
          SELECT COALESCE(fork.fork_run_ids_json, (
            SELECT json_group_array(run.run_id)
            FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = ${displayJsonField("fork.payload_json", "$.forkedFrom.threadId")}
              AND run.ordinal <= (
                SELECT ordinal FROM orchestration_v2_projection_runs
                WHERE run_id = ${displayJsonField("fork.payload_json", "$.forkedFrom.runId")}
              )
              AND NOT COALESCE(
                run.status = 'rolled_back' AND julianday(run.rolled_back_at) < julianday(fork.created_at), 0
              )
          )) AS run_ids
          FROM orchestration_v2_projection_threads AS fork WHERE fork.thread_id = ${threadId}
        `;
      return yield* decodeForkRunIds(rows[0]?.run_ids ?? "[]");
    },
    (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const delegatedHistoryIndex = sql`INDEXED BY orchestration_v2_delegated_history_idx
      WHERE type IN ('user_message', 'assistant_message', 'proposed_plan', 'file_change')`;
  const readDelegatedTimelineIndex = Effect.fn("ProjectionStore.readDelegatedTimelineIndex")(
    function* (thread: OrchestrationV2AppThread) {
      const { segments, sourceThreadIds } = yield* readDelegatedForkSegments(
        { getThreadRecords, getForkSourceRunIds },
        thread,
        Effect.fnUntraced(function* (_store, threadId, runs) {
          for (const run of runs.toReversed()) {
            if (!run.freshContext || run.status === "queued" || cancelledBeforeStart(run)) continue;
            const prompt = yield* sql<{ scheduled: number | null }>`
                SELECT json_extract(delegated_metadata, '$.scheduled') AS scheduled
                FROM orchestration_v2_projection_turn_items ${delegatedHistoryIndex}
                  AND thread_id = ${threadId} AND run_id = ${run.id} AND type = 'user_message'
                ORDER BY ordinal, turn_item_id LIMIT 1
              `.pipe(Effect.mapError(controlReadError(threadId)));
            if (prompt[0]?.scheduled !== 1) return run.ordinal;
          }
          return 0;
        }),
      );
      const rows: TimelineIndexRow[] = [];
      for (const { threadId, runs } of segments) {
        const metadata = yield* sql<{
          turn_item_id: TurnItemId;
          run_id: RunId;
          type: TimelineIndexItem["type"];
          ordinal: number;
          message_id: unknown;
          input_intent: TimelineIndexItem["inputIntent"] | null;
          created_by: TimelineIndexItem["createdBy"] | null;
          bytes: number;
        }>`
            SELECT turn_item_id, run_id, type, ordinal,
              json_extract(delegated_metadata, '$.messageId') AS message_id,
              json_extract(delegated_metadata, '$.inputIntent') AS input_intent,
              json_extract(delegated_metadata, '$.createdBy') AS created_by,
              json_extract(delegated_metadata, '$.bytes') AS bytes
            FROM orchestration_v2_projection_turn_items ${delegatedHistoryIndex}
              AND thread_id = ${threadId} AND status = 'completed'
              AND run_id IN (SELECT value FROM json_each(${encodeIdList(runs.map(({ id }) => id))}))
              AND json_extract(delegated_metadata, '$.eligible') = 1
            ORDER BY ordinal, turn_item_id
          `;
        for (const row of metadata) {
          rows.push({
            sourceThreadId: threadId,
            sourceItemId: row.turn_item_id,
            visibility: "inherited",
            delegated: true,
            item: {
              id: row.turn_item_id,
              threadId,
              runId: row.run_id,
              runStatus: "completed",
              nodeId: null,
              parentItemId: null,
              type: row.type,
              status: "completed",
              ordinal: row.ordinal,
              payloadBytes: row.bytes,
              ...(isMessageId(row.message_id) ? { messageId: row.message_id } : {}),
              ...(row.input_intent == null ? {} : { inputIntent: row.input_intent }),
              ...(row.created_by == null ? {} : { createdBy: row.created_by }),
            },
          });
        }
      }
      return { rows, sourceThreadIds };
    },
  );

  const timelinePayload = (delegated: Statement.Fragment) => sql`
      CASE WHEN ${delegated} AND item.type = 'file_change' THEN json_set(
        json_remove(item.payload_json, '$.diffStr', '$.oldStr', '$.newStr', '$.changes'),
        '$.fileName', COALESCE(
          (SELECT group_concat(json_extract(value, '$.path'), ', ')
           FROM json_each(item.payload_json, '$.changes')),
          json_extract(item.payload_json, '$.fileName')
        )
      ) ELSE item.payload_json END`;
  const hydrateDelegatedRows = Effect.fn("ProjectionStore.hydrateDelegatedRows")(function* (
    rows: ReadonlyArray<TimelineIndexRow>,
  ) {
    if (rows.length === 0) return [];
    const payloads = yield* sql<PayloadRow>`
        SELECT ${timelinePayload(sql`1`)} AS payload_json
        FROM json_each(${yield* encodeTimelineSources(
          rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
        )}) wanted
        CROSS JOIN orchestration_v2_projection_turn_items item
          ON item.turn_item_id = json_extract(wanted.value, '$.id')
          AND item.thread_id = json_extract(wanted.value, '$.threadId')
        ORDER BY wanted.key`;
    const items = yield* Effect.forEach(payloads, ({ payload_json }) =>
      decodeTurnItemPayload(payload_json).pipe(Effect.map(sanitizeDelegatedItem)),
    );
    return inheritedVisibleTurnItemsFromLocalItems(items.filter((item) => item !== null));
  });

  return {
    readProjection,
    getThreadAttachmentIds,
    getForkSourceRunIds,
    delegatedHistoryIndex,
    readDelegatedTimelineIndex,
    timelinePayload,
    hydrateDelegatedRows,
  };
};
