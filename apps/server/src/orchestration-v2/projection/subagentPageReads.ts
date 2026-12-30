import {
  extractEffortFromModelSelection,
  planProgressFromSteps,
  tokenUsageFromProviderTurn,
  truncateBoundedText,
} from "../subagentDiagnostics.ts";
import {
  type OrchestrationV2Subagent,
  type RunId,
  SUBAGENT_FAILURE_CLASS_MAX_CHARS,
  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import {
  type ProjectionStoreV2Shape,
  type ScopedPayloadRow,
  type ThreadSubagentPageRow,
  decodePlanJson,
  decodeProviderTurnPayload,
  decodeRows,
  decodeSubagentPayload,
  decodeThreadPayload,
  decodeTurnItemPayload,
  encodeIdList,
} from "./helpers.ts";
import {
  ProjectionStoreInvalidCursorError,
  isProjectionStoreInvalidCursorError,
} from "./errors.ts";
import type { ProjectionServices } from "./context.ts";
import type { ReadSupport } from "./readSupport.ts";

type Deps = Pick<ProjectionServices, "sql"> & Pick<ReadSupport, "controlReadError">;

export const makeSubagentPageReads = (ctx: Deps) => {
  const { sql, controlReadError } = ctx;

  const getSubagentCount: ProjectionStoreV2Shape["getSubagentCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  const SubagentPageCursor = Schema.fromJsonString(
    Schema.Struct({
      sortAt: Schema.String,
      subagentId: Schema.String,
    }),
  );
  const decodeSubagentPageCursor = Schema.decodeUnknownOption(SubagentPageCursor);
  const encodeSubagentPageCursor = Schema.encodeEffect(SubagentPageCursor);
  const noScopedPayloadRows: ReadonlyArray<ScopedPayloadRow> = [];
  const firstDecodedByScope = Effect.fnUntraced(function* <A, B, E>(
    rows: ReadonlyArray<ScopedPayloadRow>,
    decode: (json: string) => Effect.Effect<A, E>,
    pick: (decoded: A) => B | null,
  ) {
    const byScope = new Map<string, B>();
    for (const row of rows) {
      if (byScope.has(row.scope_id)) continue;
      const decoded = yield* decode(row.payload_json).pipe(Effect.orElseSucceed(() => null));
      const value = decoded === null ? null : pick(decoded);
      if (value !== null) byScope.set(row.scope_id, value);
    }
    return byScope;
  });
  // Subagent activity summaries, keyed by child thread or by native subagent node.
  const readSubagentWork = Effect.fnUntraced(function* (
    column: "node_id" | "thread_id",
    ids: ReadonlyArray<string>,
    failedIds: ReadonlyArray<string>,
    scope: (ids: ReadonlyArray<string>) => Statement.Fragment,
  ) {
    const key = sql(column);
    const latest = (
      table: string,
      scopeIds: ReadonlyArray<string>,
      where: Statement.Fragment,
      order: Statement.Fragment,
    ) =>
      scopeIds.length === 0
        ? Effect.succeed(noScopedPayloadRows)
        : sql<ScopedPayloadRow>`
              WITH ranked AS (
                SELECT
                  rowid AS row_id,
                  ROW_NUMBER() OVER (PARTITION BY ${key} ORDER BY ${order}) AS rn
                FROM ${sql(table)}
                WHERE ${scope(scopeIds)}
                  AND ${where}
              )
              SELECT latest.${key} AS scope_id, latest.payload_json
              FROM ranked
              JOIN ${sql(table)} latest ON latest.rowid = ranked.row_id
              WHERE ranked.rn = 1
            `;
    const toolCountRows =
      ids.length === 0
        ? []
        : yield* sql<{ readonly scope_id: string; readonly count: number }>`
              SELECT ${key} AS scope_id, COUNT(*) AS count
              FROM orchestration_v2_projection_turn_items
              WHERE ${scope(ids)}
                AND type IN ('file_change', 'command_execution', 'file_search', 'web_search', 'dynamic_tool')
              GROUP BY ${key}
            `;
    const planRows = yield* latest(
      "orchestration_v2_projection_plans",
      ids,
      sql`kind = 'todo_list'`,
      sql`rowid DESC`,
    );
    const turnRows = yield* latest(
      "orchestration_v2_projection_provider_turns",
      ids,
      sql`json_valid(payload_json) AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL`,
      sql`ordinal DESC, rowid DESC`,
    );
    const errorRows = yield* latest(
      "orchestration_v2_projection_turn_items",
      failedIds,
      sql`type = 'error'`,
      sql`updated_at DESC, ordinal DESC, turn_item_id DESC`,
    );
    return {
      toolCallCounts: new Map(toolCountRows.map((row) => [row.scope_id, row.count] as const)),
      planProgress: yield* firstDecodedByScope(planRows, decodePlanJson, (plan) =>
        plan.kind === "todo_list" ? planProgressFromSteps(plan.steps) : null,
      ),
      tokenUsage: yield* firstDecodedByScope(
        turnRows,
        decodeProviderTurnPayload,
        tokenUsageFromProviderTurn,
      ),
      failures: yield* firstDecodedByScope(errorRows, decodeTurnItemPayload, (item) =>
        item.type === "error"
          ? {
              summary: truncateBoundedText(
                item.failure.message,
                SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
              ),
              failureClass: truncateBoundedText(
                item.failure.class,
                SUBAGENT_FAILURE_CLASS_MAX_CHARS,
              ),
            }
          : null,
      ),
    };
  });
  const listThreadSubagentsPage: ProjectionStoreV2Shape["listThreadSubagentsPage"] = Effect.fn(
    "ProjectionStore.listThreadSubagentsPage",
  )(
    function* (input) {
      const limit = Math.max(1, Math.min(100, input.limit ?? 100));
      let parsedCursor: { readonly sortAt: string; readonly subagentId: string } | undefined;
      if (input.cursor !== undefined) {
        const decoded = Base64Url.decodeString(input.cursor);
        const parsed = Result.isSuccess(decoded)
          ? decodeSubagentPageCursor(decoded.success)
          : Option.none();
        if (Option.isNone(parsed))
          return yield* new ProjectionStoreInvalidCursorError({ threadId: input.threadId });
        parsedCursor = parsed.value;
      }
      const rows = yield* sql<{
        readonly subagent_id: string;
        readonly sort_at: string;
        readonly payload_json: string;
      }>`
          SELECT
            subagent_id,
            COALESCE(started_at, updated_at) AS sort_at,
            payload_json
          FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${input.threadId}${
            parsedCursor === undefined
              ? sql``
              : sql` AND (
                  COALESCE(started_at, updated_at) < ${parsedCursor.sortAt}
                  OR (
                    COALESCE(started_at, updated_at) = ${parsedCursor.sortAt}
                    AND subagent_id < ${parsedCursor.subagentId}
                  )
                )`
          }
          ORDER BY COALESCE(started_at, updated_at) DESC, subagent_id DESC
          LIMIT ${limit + 1}
        `;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const decodedSubagents = yield* decodeRows(decodeSubagentPayload, input.threadId)(pageRows);

      // Compute deterministic waveId (`${runId}:wave-${batchIndex}`) matching SubagentActivityHub
      // from persisted parent run turn-item ordinals (falling back to assistant messages when no
      // subagent turn items were persisted for a run).
      const runIds = [
        ...new Set(
          decodedSubagents
            .map((subagent) => subagent.runId)
            .filter((runId): runId is RunId => runId !== null),
        ),
      ];
      const waveBySubagentId = new Map<string, string>();
      if (runIds.length > 0) {
        const encodedRunIds = encodeIdList(runIds);
        const [runSubagentRows, runTurnItemRows] = yield* Effect.all([
          sql<{
            readonly subagent_id: string;
            readonly run_id: string;
            readonly sort_at: string;
            readonly wave_id: string | null;
          }>`
              SELECT
                subagent_id,
                run_id,
                COALESCE(started_at, updated_at) AS sort_at,
                CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.waveId') END AS wave_id
              FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${input.threadId}
                AND run_id IN (SELECT value FROM json_each(${encodedRunIds}))
              ORDER BY run_id ASC, COALESCE(started_at, updated_at) ASC, subagent_id ASC
            `,
          sql<{
            readonly run_id: string;
            readonly ordinal: number;
            readonly type: string;
            readonly node_id: string | null;
            readonly subagent_id: string | null;
            readonly text: string | null;
          }>`
              SELECT
                run_id,
                ordinal,
                type,
                node_id,
                CASE
                  WHEN type = 'subagent' AND json_valid(payload_json)
                  THEN json_extract(payload_json, '$.subagentId')
                END AS subagent_id,
                CASE
                  WHEN type = 'assistant_message' AND json_valid(payload_json)
                  THEN json_extract(payload_json, '$.text')
                END AS text
              FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${input.threadId}
                AND run_id IN (SELECT value FROM json_each(${encodedRunIds}))
                AND type IN ('subagent', 'assistant_message')
              ORDER BY run_id ASC, ordinal ASC, turn_item_id ASC
            `,
        ]);

        const runSubagentIds = new Map<string, Set<string>>();
        const runSubagentsSorted = new Map<
          string,
          Array<{ readonly subagentId: string; readonly sortAt: string }>
        >();
        for (const row of runSubagentRows) {
          let ids = runSubagentIds.get(row.run_id);
          if (ids === undefined) {
            ids = new Set();
            runSubagentIds.set(row.run_id, ids);
          }
          ids.add(row.subagent_id);
          if (row.wave_id !== null) {
            waveBySubagentId.set(row.subagent_id, row.wave_id);
            continue;
          }
          let list = runSubagentsSorted.get(row.run_id);
          if (list === undefined) {
            list = [];
            runSubagentsSorted.set(row.run_id, list);
          }
          list.push({ subagentId: row.subagent_id, sortAt: row.sort_at });
        }

        const itemsByRun = new Map<string, Array<(typeof runTurnItemRows)[number]>>();
        for (const item of runTurnItemRows) {
          let list = itemsByRun.get(item.run_id);
          if (list === undefined) {
            list = [];
            itemsByRun.set(item.run_id, list);
          }
          list.push(item);
        }

        const runStates = new Map<string, { batchIndex: number; inDelegationBurst: boolean }>();
        const fallbackRunIds: Array<string> = [];

        for (const runId of runIds) {
          const subIds = runSubagentIds.get(runId) ?? new Set<string>();
          const items = itemsByRun.get(runId) ?? [];
          let batchIndex = 0;
          let inDelegationBurst = false;
          for (const item of items) {
            if (item.type === "subagent" && item.subagent_id !== null) {
              if (subIds.has(item.subagent_id) && !waveBySubagentId.has(item.subagent_id)) {
                if (!inDelegationBurst) {
                  batchIndex += 1;
                  inDelegationBurst = true;
                }
                waveBySubagentId.set(item.subagent_id, `${runId}:wave-${batchIndex}`);
              }
            } else if (item.type === "assistant_message") {
              const isParentMessage = item.node_id === null || !subIds.has(item.node_id);
              if (
                isParentMessage &&
                typeof item.text === "string" &&
                item.text.trim().length > 0 &&
                inDelegationBurst
              ) {
                inDelegationBurst = false;
              }
            }
          }
          runStates.set(runId, { batchIndex, inDelegationBurst });
          const allInRun = runSubagentsSorted.get(runId) ?? [];
          if (allInRun.some((entry) => !waveBySubagentId.has(entry.subagentId))) {
            fallbackRunIds.push(runId);
          }
        }

        if (fallbackRunIds.length > 0) {
          const assistantMsgRows = yield* sql<{
            readonly run_id: string;
            readonly node_id: string | null;
            readonly created_at: string;
            readonly text: string | null;
          }>`
              SELECT
                run_id,
                node_id,
                created_at,
                CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.text') END AS text
              FROM orchestration_v2_projection_messages
              WHERE thread_id = ${input.threadId}
                AND run_id IN (SELECT value FROM json_each(${encodeIdList(fallbackRunIds)}))
                AND role = 'assistant'
              ORDER BY run_id ASC, created_at ASC, message_id ASC
            `;
          const messagesByRun = new Map<string, Array<(typeof assistantMsgRows)[number]>>();
          for (const msg of assistantMsgRows) {
            let list = messagesByRun.get(msg.run_id);
            if (list === undefined) {
              list = [];
              messagesByRun.set(msg.run_id, list);
            }
            list.push(msg);
          }

          for (const runId of fallbackRunIds) {
            const subIds = runSubagentIds.get(runId) ?? new Set<string>();
            const state = runStates.get(runId) ?? { batchIndex: 0, inDelegationBurst: false };
            const unassigned = (runSubagentsSorted.get(runId) ?? []).filter(
              (entry) => !waveBySubagentId.has(entry.subagentId),
            );
            const parentMessages = (messagesByRun.get(runId) ?? []).filter(
              (msg) =>
                (msg.node_id === null || !subIds.has(msg.node_id)) &&
                typeof msg.text === "string" &&
                msg.text.trim().length > 0,
            );
            type FallbackEvent =
              | { readonly kind: "subagent"; readonly at: string; readonly subagentId: string }
              | { readonly kind: "message"; readonly at: string };
            const timeline: Array<FallbackEvent> = [
              ...unassigned.map((entry) => ({
                kind: "subagent" as const,
                at: entry.sortAt,
                subagentId: entry.subagentId,
              })),
              ...parentMessages.map((msg) => ({
                kind: "message" as const,
                at: msg.created_at,
              })),
            ].toSorted((left, right) => {
              const cmp = left.at.localeCompare(right.at);
              if (cmp !== 0) return cmp;
              if (left.kind !== right.kind) return left.kind === "subagent" ? -1 : 1;
              return left.kind === "subagent" && right.kind === "subagent"
                ? left.subagentId.localeCompare(right.subagentId)
                : 0;
            });
            for (const event of timeline) {
              if (event.kind === "subagent") {
                if (!state.inDelegationBurst) {
                  state.batchIndex += 1;
                  state.inDelegationBurst = true;
                }
                waveBySubagentId.set(event.subagentId, `${runId}:wave-${state.batchIndex}`);
              } else if (state.inDelegationBurst) {
                state.inDelegationBurst = false;
              }
            }
          }
        }
      }

      const childThreadIds = [
        ...new Set(
          decodedSubagents
            .map((subagent) => subagent.childThreadId)
            .filter((childThreadId): childThreadId is ThreadId => childThreadId !== null),
        ),
      ];
      const nativeNodeIds = [
        ...new Set(
          decodedSubagents
            .filter((subagent) => subagent.childThreadId === null)
            .map((subagent) => subagent.id),
        ),
      ];
      const failedChildThreadIds = [
        ...new Set(
          decodedSubagents
            .filter(
              (
                subagent,
              ): subagent is OrchestrationV2Subagent & { readonly childThreadId: ThreadId } =>
                subagent.status === "failed" && subagent.childThreadId !== null,
            )
            .map((subagent) => subagent.childThreadId),
        ),
      ];
      const failedNativeNodeIds = [
        ...new Set(
          decodedSubagents
            .filter((subagent) => subagent.status === "failed" && subagent.childThreadId === null)
            .map((subagent) => subagent.id),
        ),
      ];

      const effortByChildThreadId = new Map<string, string | null>();
      if (childThreadIds.length > 0) {
        const childThreadRows = yield* sql<{
          readonly thread_id: string;
          readonly payload_json: string;
        }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_threads
            WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(childThreadIds)}))
          `;
        for (const row of childThreadRows) {
          const decoded = yield* decodeThreadPayload(row.payload_json).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (decoded !== null) {
            effortByChildThreadId.set(
              row.thread_id,
              extractEffortFromModelSelection(decoded.modelSelection),
            );
          }
        }
      }
      const childWork = yield* readSubagentWork(
        "thread_id",
        childThreadIds,
        failedChildThreadIds,
        (ids) => sql`thread_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`,
      );
      const nativeWork = yield* readSubagentWork(
        "node_id",
        nativeNodeIds,
        failedNativeNodeIds,
        (ids) =>
          sql`thread_id = ${input.threadId}
              AND node_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`,
      );

      const subagents: ReadonlyArray<ThreadSubagentPageRow> = decodedSubagents.map((subagent) => {
        // App-owned children keep their work in their own thread; native ones under their node.
        const [work, workKey] =
          subagent.childThreadId !== null
            ? [childWork, subagent.childThreadId]
            : [nativeWork, subagent.id];
        const failure = work.failures.get(workKey);
        const effort =
          extractEffortFromModelSelection(subagent.modelSelection) ??
          (subagent.childThreadId !== null
            ? (effortByChildThreadId.get(subagent.childThreadId) ?? null)
            : null);
        const toolCallCount = work.toolCallCounts.get(workKey) ?? 0;
        const planProgress = work.planProgress.get(workKey) ?? null;
        const tokenUsage = work.tokenUsage.get(workKey) ?? null;
        return {
          ...subagent,
          waveId:
            subagent.waveId ??
            (subagent.runId === null
              ? null
              : (waveBySubagentId.get(subagent.id) ?? `${subagent.runId}:wave-1`)),
          effort,
          toolCallCount,
          failureSummary:
            subagent.status === "failed"
              ? (failure?.summary ??
                truncateBoundedText(
                  subagent.result ?? subagent.progress,
                  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
                ))
              : null,
          failureClass: subagent.status === "failed" ? (failure?.failureClass ?? null) : null,
          planProgress,
          tokenUsage,
        };
      });
      const lastRow = pageRows.at(-1);
      const nextCursor =
        hasMore && lastRow !== undefined
          ? Base64Url.encode(
              yield* encodeSubagentPageCursor({
                sortAt: lastRow.sort_at,
                subagentId: lastRow.subagent_id,
              }),
            )
          : null;
      return { subagents, nextCursor };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreInvalidCursorError(cause)
            ? cause
            : controlReadError(input.threadId)(cause),
        ),
      ),
  );

  return {
    getSubagentCount,
    listThreadSubagentsPage,
  };
};
