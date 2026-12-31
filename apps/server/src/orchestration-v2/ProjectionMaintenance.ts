import type { ThreadId } from "@hobotnica/contracts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type * as SqlError from "effect/sql/SqlError";

import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { encodeIdList } from "./projection/helpers.ts";
import { extractActivitySearchText } from "./extendedSearchIndex.ts";
import {
  capDynamicToolInput,
  capDynamicToolOutput,
  truncateUtf8Head,
  truncateUtf8Tail,
  utf8ByteLength,
} from "./storageCaps.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectionMaintenanceV2Shape {
  /**
   * Deletes events the projections already cover once they are older than the retained history,
   * then purges any deleted thread that still holds conversation content.
   */
  readonly pruneEventStore: (betweenPages?: Effect.Effect<void>) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly purgedRowCount: number;
      readonly compactedRowCount?: number;
      readonly reclaimableBytes: number;
    },
    ProjectionMaintenanceError
  >;
  /**
   * Removes a deleted thread's conversation, and that of deleted run-fork sources it alone kept.
   * Returns the number of rows removed.
   */
  readonly purgeDeletedThread: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionMaintenanceError>;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("hobotnica/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.hours(2);
// Matches EffectOutbox.SETTLED_EFFECT_RETENTION so settled deduplication receipts age out together.
const COMMAND_RECEIPT_RETENTION = Duration.days(7);
const SETTLED_SUBAGENT_COMPACTION_AGE = Duration.hours(24);
const SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES = 8 * 1024;
const SETTLED_SUBAGENT_PROMPT_MAX_BYTES = 2 * 1024;
const TERMINAL_SUBAGENT_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const SETTLED_THREAD_BATCH_SIZE = 128;
const REFERENCE_SCAN_WINDOW = 1000;
// Bounds how long one purge statement holds the writer: on a real database a 500-row batch of
// turn items took about 400 ms, index and count-trigger work included.
const PURGE_BATCH_SIZE = 50;
// Titles default to the first message, so a tombstone cannot keep the real one.
export const DELETED_THREAD_TITLE = "Deleted thread";

// Every thread_id table that holds conversation text. The thread row stays as the tombstone, and
// the metadata that storage cleanup and usage history still read (provider sessions,
// provider turns, run attempts, context transfers) stays with it.
export const DELETED_THREAD_CONTENT_TABLES = [
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_runs",
  "orchestration_v2_run_ledger",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_waves",
  "orchestration_v2_projection_wave_members",
  "orchestration_v2_projection_wake_groups",
  "orchestration_v2_projection_task_timeout_blockers",
  "orchestration_v2_projection_task_timeouts",
  "orchestration_v2_thread_watches",
] as const;

export function deletedThreadContentPredicate(
  sql: SqlClient.SqlClient,
  table: (typeof DELETED_THREAD_CONTENT_TABLES)[number],
  thread: Statement.Fragment,
) {
  switch (table) {
    case "orchestration_v2_projection_wave_members":
      return sql`thread_id = ${thread} OR parent_thread_id = ${thread}`;
    case "orchestration_v2_projection_wake_groups":
      return sql`parent_thread_id = ${thread}`;
    case "orchestration_v2_projection_task_timeouts":
      return sql`parent_thread_id = ${thread} OR child_thread_id = ${thread}`;
    case "orchestration_v2_projection_task_timeout_blockers":
      return sql`source_thread_id = ${thread} OR timed_task_id IN (
        SELECT task_id FROM orchestration_v2_projection_task_timeouts
        WHERE parent_thread_id = ${thread} OR child_thread_id = ${thread}
      )`;
    case "orchestration_v2_thread_watches":
      // The watcher owns the watch: a grouped wake still counts a deleted target.
      return sql`watcher_thread_id = ${thread}`;
    default:
      return sql`thread_id = ${thread}`;
  }
}

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.promptSequence') END AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND CASE WHEN json_valid(payload_json)
              THEN json_type(payload_json, '$.promptSequence') END = 'integer'
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    // Appends after the reader scan can borrow an anchor until the writer transaction starts.
    const deleteUnreferencedEvents = Effect.fnUntraced(function* (
      candidates: ReadonlyArray<number>,
      references: { readonly anchors: Set<number>; through: number },
    ) {
      const appended = yield* sql<{
        readonly sequence: number;
        readonly prompt_sequence: number | null;
      }>`
        SELECT
          sequence,
          CASE
            WHEN event_type IN ('subagent.updated', 'turn-item.updated') AND json_valid(payload_json)
            THEN CASE WHEN json_type(payload_json, '$.promptSequence') = 'integer'
              THEN json_extract(payload_json, '$.promptSequence') END
          END AS prompt_sequence
        FROM orchestration_events
        WHERE sequence > ${references.through}
      `;
      for (const row of appended) {
        if (row.prompt_sequence !== null) references.anchors.add(row.prompt_sequence);
        references.through = Math.max(references.through, row.sequence);
      }
      const obsolete = candidates.filter((sequence) => !references.anchors.has(sequence));
      if (obsolete.length === 0) return 0;
      yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
      return obsolete.length;
    }, sql.withTransaction);

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      const keptHeadReferences = yield* sql<{ readonly prompt_sequence: number }>`
        SELECT CASE WHEN json_valid(event.payload_json)
          THEN json_extract(event.payload_json, '$.promptSequence') END AS prompt_sequence
        FROM (
          SELECT MAX(sequence) AS sequence FROM orchestration_events
          GROUP BY aggregate_kind, stream_id
        ) AS heads
        JOIN orchestration_events AS event ON event.sequence = heads.sequence
        WHERE heads.sequence <= ${throughSequence}
          AND event.event_type IN ('subagent.updated', 'turn-item.updated')
          AND CASE WHEN json_valid(event.payload_json)
            THEN json_type(event.payload_json, '$.promptSequence') END = 'integer'
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of keptHeadReferences) referenced.add(row.prompt_sequence);
      yield* betweenPages;
      const references = { anchors: referenced, through: head };
      let deleted = 0;
      let cursor = 0;
      while (cursor < throughSequence) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              WHEN event.application_event_version = 1 THEN 0
              -- Retain thread.created so replay and thread-existence scans stay intact.
              WHEN event.event_type = 'thread.created' THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND json_extract(event.payload_json, '$.status') = 'running' THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.stream_version = (
                SELECT MAX(newer.stream_version) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => row.prunable === 1).map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* deleteUnreferencedEvents(candidates, references);
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? throughSequence;
      }
      return deleted;
    });

    // Sweeps any superseded streaming snapshots that escaped append-time cleanup, preserving promptSequence anchors.
    const sweepSupersededStreamingEvents = Effect.fnUntraced(function* (
      head: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let deleted = 0;
      let cursor = 0;
      let references: { readonly anchors: Set<number>; through: number } | undefined;
      while (cursor < head) {
        const rows = yield* sql<{ readonly sequence: number; readonly superseded: number }>`
          WITH candidates AS MATERIALIZED (
            SELECT sequence, stream_id, event_type,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.id') END AS item_id
            FROM orchestration_events INDEXED BY orchestration_events_streaming_sweep_idx
            WHERE sequence > ${cursor}
              AND sequence <= ${head}
              AND application_event_version = 2
              AND aggregate_kind = 'thread'
              AND event_type IN ('message.updated', 'turn-item.updated')
              AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.streaming') END = 1
            ORDER BY sequence ASC
            LIMIT ${PAGE_SIZE}
          )
          SELECT candidate.sequence,
            EXISTS (
              SELECT 1
              FROM orchestration_events AS newer
              WHERE newer.application_event_version = 2
                AND newer.aggregate_kind = 'thread'
                AND newer.event_type IN ('message.updated', 'turn-item.updated')
                AND newer.stream_id = candidate.stream_id
                AND newer.sequence > candidate.sequence
                AND newer.sequence <= ${head}
                AND newer.event_type = candidate.event_type
                AND CASE WHEN json_valid(newer.payload_json)
                  THEN json_extract(newer.payload_json, '$.id') END = candidate.item_id
            ) AS superseded
          FROM candidates AS candidate
          ORDER BY candidate.sequence ASC
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) break;
        const candidates = rows.filter((row) => row.superseded === 1).map((row) => row.sequence);
        cursor = rows.at(-1)!.sequence;
        if (candidates.length === 0) {
          yield* betweenPages;
          if (rows.length < PAGE_SIZE) break;
          continue;
        }
        references ??= {
          anchors: yield* readPromptReferences(candidates[0]!, head, betweenPages),
          through: head,
        };
        yield* Effect.yieldNow;
        deleted += yield* deleteUnreferencedEvents(candidates, references);
        yield* Effect.yieldNow;
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
      }
      return deleted;
    });

    const compactTurnItemPayload = (
      type: string,
      payloadJson: string,
    ): { readonly payloadJson: string; readonly extendedSearchText: string | null } | null => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadJson);
      } catch {
        return null;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      let changed = false;
      const next: Record<string, unknown> = { ...record };

      switch (type) {
        case "command_execution":
          if (typeof record.input === "string") {
            const cappedInput = truncateUtf8Head(
              record.input,
              SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES,
            );
            if (cappedInput !== record.input) {
              next.input = cappedInput;
              changed = true;
            }
          }
          if (typeof record.output === "string") {
            const capped = truncateUtf8Tail(record.output, SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES);
            if (capped !== record.output) {
              next.output = capped;
              changed = true;
            }
          }
          break;
        case "dynamic_tool":
          if (record.input !== undefined) {
            const cappedInput = capDynamicToolInput(
              record.input,
              SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES,
            );
            if (cappedInput !== record.input) {
              next.input = cappedInput;
              changed = true;
            }
          }
          if (record.output !== undefined) {
            const capped = capDynamicToolOutput(
              record.output,
              SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES,
            );
            if (capped !== record.output) {
              next.output = capped;
              changed = true;
            }
          }
          break;
        case "reasoning":
          if (typeof record.text === "string") {
            const capped = truncateUtf8Head(record.text, SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES);
            if (capped !== record.text) {
              next.text = capped;
              changed = true;
            }
          }
          break;
        case "file_change":
          for (const field of ["diffStr", "oldStr", "newStr"] as const) {
            const value = record[field];
            if (typeof value === "string") {
              const capped = truncateUtf8Head(value, SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES);
              if (capped !== value) {
                next[field] = capped;
                changed = true;
              }
            }
          }
          break;
        default:
          return null;
      }

      if (!changed) return null;
      const serialized = JSON.stringify(next);
      return utf8ByteLength(serialized) < utf8ByteLength(payloadJson)
        ? { payloadJson: serialized, extendedSearchText: extractActivitySearchText(next) }
        : null;
    };

    const compactSubagentPayload = (payloadJson: string): string | null => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadJson);
      } catch {
        return null;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      if (typeof record.prompt !== "string") return null;
      const cappedPrompt = truncateUtf8Head(record.prompt, SETTLED_SUBAGENT_PROMPT_MAX_BYTES);
      if (cappedPrompt === record.prompt) return null;
      const serialized = JSON.stringify({ ...record, prompt: cappedPrompt });
      return utf8ByteLength(serialized) < utf8ByteLength(payloadJson) ? serialized : null;
    };

    const isStillSettledSubagentThread = Effect.fnUntraced(function* (
      threadId: string,
      cutoffMs: number,
    ) {
      const rows = yield* sql<{ readonly settled_at: string }>`
        SELECT json_extract(payload_json, '$.settledAt') AS settled_at
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(payload_json, '$.settledAt') IS NOT NULL
      `;
      const settledAt = rows[0]?.settled_at;
      if (settledAt === undefined) return false;
      const settledMs = Date.parse(settledAt);
      return Number.isFinite(settledMs) && settledMs <= cutoffMs;
    });

    // Trims oversized tool outputs, reasoning, and subagent prompts on settled >24h subagents while keeping final answers and result summaries intact.
    const compactSettledSubagents = Effect.fnUntraced(function* (
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
    ) {
      const cutoffMs =
        DateTime.toEpochMillis(now) - Duration.toMillis(SETTLED_SUBAGENT_COMPACTION_AGE);
      const threadRows = yield* sql<{
        readonly thread_id: string;
        readonly settled_at: string;
      }>`
        SELECT
          thread_id,
          json_extract(payload_json, '$.settledAt') AS settled_at
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(payload_json, '$.settledAt') IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);

      const settledSubagentThreadIds = threadRows
        .filter((row) => {
          const settledMs = Date.parse(row.settled_at);
          return Number.isFinite(settledMs) && settledMs <= cutoffMs;
        })
        .map((row) => row.thread_id);
      const settledSet = new Set(settledSubagentThreadIds);

      let compacted = 0;

      // json_each returns decoded strings and serialized objects/arrays, matching the cappers.
      const oversizedTool = sql`
        type IN ('command_execution', 'dynamic_tool', 'reasoning', 'file_change')
        AND octet_length(payload_json) > ${SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES}
        AND CASE WHEN json_valid(payload_json) THEN EXISTS (
          SELECT 1 FROM json_each(payload_json) AS field
          WHERE field.key IN ('input', 'output', 'text', 'diffStr', 'oldStr', 'newStr')
            AND octet_length(field.value) > ${SETTLED_SUBAGENT_TOOL_OUTPUT_MAX_BYTES}
        ) END
      `;
      // Keep idle archives cheap without excluding settled children from the separate prompt pass.
      const candidates: string[] = [];
      for (
        let start = 0;
        start < settledSubagentThreadIds.length;
        start += SETTLED_THREAD_BATCH_SIZE
      ) {
        const batch = settledSubagentThreadIds.slice(start, start + SETTLED_THREAD_BATCH_SIZE);
        const matches = yield* sql<{ readonly thread_id: string }>`
          SELECT child.value AS thread_id FROM json_each(${encodeIdList(batch)}) AS child
          WHERE EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items
            WHERE thread_id = child.value AND ${oversizedTool}
          )
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of matches) candidates.push(row.thread_id);
        yield* Effect.yieldNow;
        yield* betweenPages;
      }
      // Offline doctor can compact a database before migration 011 has run.
      const hasSearchText =
        candidates.length > 0 &&
        (yield* sql`
        SELECT 1 FROM pragma_table_info('orchestration_v2_projection_turn_items')
        WHERE name = 'extended_search_text'
      `).length > 0;
      for (const threadId of candidates) {
        let cursor = "";
        for (;;) {
          const rows = yield* sql<{
            readonly turn_item_id: string;
            readonly type: string;
            readonly payload_json: string;
          }>`
            SELECT turn_item_id, type, payload_json
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId}
              AND ${oversizedTool}
              AND turn_item_id > ${cursor}
            ORDER BY turn_item_id ASC
            LIMIT ${PAGE_SIZE}
          `.pipe(NodeSqliteClient.readOnly);
          if (rows.length === 0) break;
          const updates: Array<{
            readonly turnItemId: string;
            readonly originalPayloadJson: string;
            readonly nextPayloadJson: string;
            readonly nextSearchText: string | null;
          }> = [];
          for (const row of rows) {
            const compactedItem = compactTurnItemPayload(row.type, row.payload_json);
            if (compactedItem !== null) {
              updates.push({
                turnItemId: row.turn_item_id,
                originalPayloadJson: row.payload_json,
                nextPayloadJson: compactedItem.payloadJson,
                nextSearchText: compactedItem.extendedSearchText,
              });
            }
          }
          yield* Effect.yieldNow;
          if (updates.length > 0) {
            // Re-verify settled eligibility inside the write transaction and guard each row with CAS.
            const txCompacted = yield* sql.withTransaction(
              Effect.gen(function* () {
                if (!(yield* isStillSettledSubagentThread(threadId, cutoffMs))) {
                  return 0;
                }
                let updatedCount = 0;
                for (const update of updates) {
                  const updatedRows = yield* sql<{ readonly updated: number }>`
                      UPDATE orchestration_v2_projection_turn_items
                      SET payload_json = ${update.nextPayloadJson}
                          ${hasSearchText ? sql`, extended_search_text = ${update.nextSearchText}` : sql``}
                      WHERE turn_item_id = ${update.turnItemId}
                        AND thread_id = ${threadId}
                        AND payload_json = ${update.originalPayloadJson}
                      RETURNING 1 AS updated
                    `;
                  updatedCount += updatedRows.length;
                }
                return updatedCount;
              }),
            );
            compacted += txCompacted;
            yield* Effect.yieldNow;
          }
          yield* betweenPages;
          if (rows.length < PAGE_SIZE) break;
          cursor = rows.at(-1)?.turn_item_id ?? cursor;
        }
      }

      let subagentCursor = "";
      for (;;) {
        const rows = yield* sql<{
          readonly subagent_id: string;
          readonly thread_id: string;
          readonly child_thread_id: string | null;
          readonly status: string;
          readonly completed_at: string | null;
          readonly payload_json: string;
        }>`
          SELECT subagent_id, thread_id, child_thread_id, status, completed_at, payload_json
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id > ${subagentCursor}
            -- A prompt is no longer than its payload, so most rows skip the JSON parse.
            AND CASE WHEN octet_length(payload_json) > ${SETTLED_SUBAGENT_PROMPT_MAX_BYTES}
                AND json_valid(payload_json)
              THEN octet_length(COALESCE(json_extract(payload_json, '$.prompt'), ''))
                > ${SETTLED_SUBAGENT_PROMPT_MAX_BYTES}
              ELSE 0 END
          ORDER BY subagent_id ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) break;
        const updates: Array<{
          readonly subagentId: string;
          readonly threadId: string;
          readonly childThreadId: string | null;
          readonly originalPayloadJson: string;
          readonly nextPayloadJson: string;
        }> = [];
        for (const row of rows) {
          const isSettledChild =
            (row.child_thread_id !== null && settledSet.has(row.child_thread_id)) ||
            settledSet.has(row.thread_id);
          const isSettledNative =
            row.child_thread_id === null &&
            TERMINAL_SUBAGENT_STATUSES.has(row.status) &&
            row.completed_at !== null &&
            Number.isFinite(Date.parse(row.completed_at)) &&
            Date.parse(row.completed_at) <= cutoffMs;
          if (!isSettledChild && !isSettledNative) continue;
          const nextPayloadJson = compactSubagentPayload(row.payload_json);
          if (nextPayloadJson !== null) {
            updates.push({
              subagentId: row.subagent_id,
              threadId: row.thread_id,
              childThreadId: row.child_thread_id,
              originalPayloadJson: row.payload_json,
              nextPayloadJson,
            });
          }
        }
        yield* Effect.yieldNow;
        if (updates.length > 0) {
          const txCompacted = yield* sql.withTransaction(
            Effect.gen(function* () {
              const eligibilityCache = new Map<string, boolean>();
              const checkThreadEligible = Effect.fnUntraced(function* (targetThreadId: string) {
                const cached = eligibilityCache.get(targetThreadId);
                if (cached !== undefined) return cached;
                const result = yield* isStillSettledSubagentThread(targetThreadId, cutoffMs);
                eligibilityCache.set(targetThreadId, result);
                return result;
              });

              let updatedCount = 0;
              for (const update of updates) {
                let stillEligible = false;
                if (update.childThreadId !== null) {
                  stillEligible =
                    (yield* checkThreadEligible(update.childThreadId)) ||
                    (yield* checkThreadEligible(update.threadId));
                } else {
                  const currentRows = yield* sql<{
                    readonly status: string;
                    readonly completed_at: string | null;
                  }>`
                    SELECT status, completed_at
                    FROM orchestration_v2_projection_subagents
                    WHERE subagent_id = ${update.subagentId}
                  `;
                  const current = currentRows[0];
                  stillEligible =
                    (current !== undefined &&
                      TERMINAL_SUBAGENT_STATUSES.has(current.status) &&
                      current.completed_at !== null &&
                      Number.isFinite(Date.parse(current.completed_at)) &&
                      Date.parse(current.completed_at) <= cutoffMs) ||
                    (yield* checkThreadEligible(update.threadId));
                }
                if (!stillEligible) continue;

                const updatedRows = yield* sql<{ readonly updated: number }>`
                  UPDATE orchestration_v2_projection_subagents
                  SET payload_json = ${update.nextPayloadJson}
                  WHERE subagent_id = ${update.subagentId}
                    AND payload_json = ${update.originalPayloadJson}
                  RETURNING 1 AS updated
                `;
                updatedCount += updatedRows.length;
              }
              return updatedCount;
            }),
          );
          compacted += txCompacted;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        subagentCursor = rows.at(-1)?.subagent_id ?? subagentCursor;
      }

      return compacted;
    });

    const isRunFork = sql`CASE WHEN json_valid(fork.payload_json)
      THEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run' ELSE 0 END`;

    // A run fork shows its source's history without copying it, through any chain of forks. Such
    // a deleted thread keeps its content until every live thread that shows it is deleted too.
    const purgeableThreads = (
      deletedThreadId: ThreadId | undefined,
      contentTables: ReadonlyArray<(typeof DELETED_THREAD_CONTENT_TABLES)[number]>,
    ) =>
      sql<{
        readonly thread_id: string;
      }>`
      WITH RECURSIVE shown(thread_id) AS (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
        UNION
        SELECT json_extract(fork.payload_json, '$.forkedFrom.threadId')
        FROM shown
        JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
        WHERE ${isRunFork}
      ),
      candidate(thread_id) AS (${
        deletedThreadId === undefined
          ? sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL`
          : // Deleting a fork can release the deleted sources it was the last to show.
            sql`
              SELECT ${deletedThreadId}
              UNION
              SELECT json_extract(fork.payload_json, '$.forkedFrom.threadId')
              FROM candidate
              JOIN orchestration_v2_projection_threads AS fork
                ON fork.thread_id = candidate.thread_id
              WHERE ${isRunFork}
            `
      })
      SELECT thread.thread_id
      FROM candidate
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = candidate.thread_id
      WHERE thread.deleted_at IS NOT NULL
        AND thread.thread_id NOT IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL)
        -- An unreadable thread may show any deleted one, so nothing is purged until it is repaired.
        AND NOT EXISTS (
          SELECT 1 FROM shown JOIN orchestration_v2_projection_threads AS unreadable
            ON unreadable.thread_id = shown.thread_id
          WHERE NOT json_valid(unreadable.payload_json)
        )
        -- Its tombstone is made from the stored row.
        AND json_valid(thread.payload_json)
        -- Earlier effects still read the thread; a later purge or sweep takes it.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id
            AND effect.status IN ('pending', 'running')
            -- Title generation has its own lane and needs nothing the purge removes.
            AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
        )
        -- A live parent settles its delegated task from this child's runs.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND task.status IN ('idle', 'pending', 'running', 'waiting', 'paused')
            AND parent.deleted_at IS NULL
        )
        -- The delete's own purge always runs; the sweep only takes threads with something left.
        AND ${
          deletedThreadId !== undefined
            ? sql`1 = 1`
            : sql.or([
                sql`thread.title <> ${DELETED_THREAD_TITLE}`,
                // A thread renamed to the placeholder still has its first title in thread.created.
                sql`EXISTS (
            SELECT 1 FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = thread.thread_id
              AND event_type IN ('thread.created', 'thread.deleted')
              AND json_extract(payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE}
          )`,
                sql`json_type(thread.payload_json, '$.guestShare') IS NOT NULL`,
                // An interrupted pass leaves events the purge does not keep.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_events
                    INDEXED BY idx_orchestration_events_agent_stream_sequence
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = thread.thread_id
                    AND event_type NOT IN ('thread.created', 'thread.deleted')
                    AND NOT (
                      event_type = 'run.updated'
                      AND json_extract(payload_json, '$.status') = 'running'
                    )
                )`,
                // The purge deletes settled requests and clears a failed one's error.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_v2_effect_outbox AS effect
                  WHERE effect.thread_id = thread.thread_id
                    AND effect.effect_type <> 'thread-content.purge'
                    AND (
                      effect.status IN ('succeeded', 'cancelled')
                      OR (effect.status = 'failed' AND effect.last_error IS NOT NULL)
                    )
                )`,
                sql`EXISTS (
                  SELECT 1 FROM orchestration_command_receipts
                  WHERE aggregate_kind = 'thread'
                    AND aggregate_id = thread.thread_id
                )`,
                ...contentTables.map(
                  (table) =>
                    sql`EXISTS (
                      SELECT 1 FROM ${sql(table)}
                      WHERE ${deletedThreadContentPredicate(sql, table, sql`thread.thread_id`)}
                    )`,
                ),
              ])
        }
    `.pipe(NodeSqliteClient.readOnly);

    const purgeThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      betweenPages: Effect.Effect<void>,
    ) {
      // Offline compaction runs before migrations, so a later migration's table may not exist yet.
      const tables = new Set(
        (yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'
        `.pipe(NodeSqliteClient.readOnly)).map((row) => row.name),
      );
      const contentTables = DELETED_THREAD_CONTENT_TABLES.filter((table) => tables.has(table));
      const threads = yield* purgeableThreads(deletedThreadId, contentTables);
      const unreadable = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE NOT json_valid(payload_json)
      `.pipe(NodeSqliteClient.readOnly);
      if (unreadable.length > 0) {
        yield* Effect.logWarning(
          "Unreadable thread rows defer purging the deleted threads they may still show",
          { threadIds: unreadable.map((row) => row.thread_id) },
        );
      }
      let purged = 0;
      let deletedReceipts = 0;
      // Each statement commits on its own, so a huge thread never holds the writer for long.
      const drain = Effect.fnUntraced(function* (
        deleteBatch: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
      ) {
        for (;;) {
          const rows = yield* deleteBatch;
          purged += rows.length;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (rows.length < PURGE_BATCH_SIZE) return;
        }
      });
      for (const { thread_id: threadId } of threads) {
        const tombstone = sql`(
          SELECT json_remove(json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}), '$.guestShare')
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        )`;
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_remove(
            json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
            '$.guestShare'
          )
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${threadId}
            AND event_type IN ('thread.created', 'thread.deleted')
        `;
        // The head row only holds the stream's position, so any other head becomes the tombstone.
        // First, so the head never borrows a prompt from an anchor already deleted below.
        yield* sql`
          UPDATE orchestration_events
          SET event_type = 'thread.deleted', payload_json = ${tombstone}, metadata_json = '{}'
          WHERE sequence = (
              SELECT MAX(sequence) FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            )
            AND event_type NOT IN ('thread.created', 'thread.deleted')
            AND NOT (
              event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'
            )
        `;
        for (const table of contentTables) {
          yield* drain(sql`
            DELETE FROM ${sql(table)}
            WHERE rowid IN (
              SELECT rowid FROM ${sql(table)}
              WHERE ${deletedThreadContentPredicate(sql, table, sql`${threadId}`)}
              LIMIT ${PURGE_BATCH_SIZE}
            )
            RETURNING 1 AS purged
          `);
        }
        // Keep only what the pruner keeps for any stream: replay still delivers the deletion.
        yield* drain(sql`
          DELETE FROM orchestration_events
          WHERE sequence IN (
            SELECT sequence FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
              AND event_type NOT IN ('thread.created', 'thread.deleted')
              AND NOT (
                event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'
              )
              AND sequence < (
                SELECT MAX(sequence) FROM orchestration_events
                WHERE application_event_version = 2
                  AND aggregate_kind = 'thread'
                  AND stream_id = ${threadId}
              )
            -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
            ORDER BY sequence DESC
            LIMIT ${PURGE_BATCH_SIZE}
          )
          RETURNING 1 AS purged
        `);
        // Receipts can hold rejection text and launchSelection JSON for a deleted thread.
        for (;;) {
          const receiptRows = yield* sql<{ readonly command_id: string }>`
            SELECT command_id
            FROM orchestration_command_receipts
            WHERE aggregate_kind = 'thread'
              AND aggregate_id = ${threadId}
            LIMIT ${PURGE_BATCH_SIZE}
          `.pipe(NodeSqliteClient.readOnly);
          if (receiptRows.length === 0) break;
          yield* Effect.yieldNow;
          const removed = yield* sql`
            DELETE FROM orchestration_command_receipts
            WHERE command_id IN ${sql.in(receiptRows.map((row) => row.command_id))}
            RETURNING 1 AS purged
          `;
          deletedReceipts += removed.length;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (receiptRows.length < PURGE_BATCH_SIZE) break;
        }
        // Settled requests can hold answers, feedback, and titles. A failed one stays as the
        // marker that keeps a deleted thread's worktree, so only its text goes.
        yield* sql`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
        `;
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET payload_json = CASE
            WHEN json_type(payload_json, '$.title') = 'text'
              THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
            ELSE json_remove(payload_json, '$.feedback', '$.answers')
          END,
            last_error = NULL
          WHERE thread_id = ${threadId} AND status = 'failed'
        `;
        // Last, because the new title is what marks the purge as done.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstone}
          WHERE thread_id = ${threadId}
        `;
      }
      return { purgedRowCount: purged, deletedReceiptCount: deletedReceipts };
    });

    const pruneExpiredReceipts = Effect.fnUntraced(function* (
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
    ) {
      const cutoffIso = DateTime.formatIso(
        DateTime.subtractDuration(now, COMMAND_RECEIPT_RETENTION),
      );
      let deleted = 0;
      let cursor = "";
      for (;;) {
        const rows = yield* sql<{ readonly command_id: string }>`
          SELECT command_id
          FROM orchestration_command_receipts
          WHERE command_id > ${cursor}
            AND status IN ('accepted', 'rejected')
            AND accepted_at < ${cutoffIso}
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox AS effect
              WHERE effect.command_id = orchestration_command_receipts.command_id
                AND effect.status IN ('pending', 'running')
            )
          ORDER BY command_id ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) break;
        cursor = rows.at(-1)!.command_id;
        yield* Effect.yieldNow;
        const removed = yield* sql`
          DELETE FROM orchestration_command_receipts
          WHERE command_id IN ${sql.in(rows.map((row) => row.command_id))}
          RETURNING 1 AS deleted
        `;
        deleted += removed.length;
        yield* Effect.yieldNow;
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
      }
      return deleted;
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (threadId) =>
      purgeThreads(threadId, Effect.void).pipe(
        Effect.map(
          ({ purgedRowCount, deletedReceiptCount }) => purgedRowCount + deletedReceiptCount,
        ),
        Effect.withSpan("ProjectionMaintenance.purgeDeletedThread"),
        Effect.mapError(
          (cause) => new ProjectionMaintenanceError({ operation: "purge deleted thread", cause }),
        ),
      );

    // A pass prunes through the mark the previous pass left once RETAINED_EVENT_HISTORY has passed,
    // sweeps straggler streaming snapshots, purges deleted threads, and compacts settled >24h subagents.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (betweenPages: Effect.Effect<void> = Effect.void) {
        const now = yield* DateTime.now;
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections', ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH}
          )
        `.pipe(NodeSqliteClient.readOnly);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const projected = read("thread-projections")?.last_sequence ?? 0;
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number }>`
          SELECT COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence
        `.pipe(NodeSqliteClient.readOnly);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += yield* pruneEvents(throughSequence, head, betweenPages);
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        deletedEventCount += yield* sweepSupersededStreamingEvents(head, betweenPages);

        // Catches threads deleted before purging existed, and any purge a crash interrupted.
        const { purgedRowCount, deletedReceiptCount: purgedReceiptCount } = yield* purgeThreads(
          undefined,
          betweenPages,
        );
        const expiredReceiptCount = yield* pruneExpiredReceipts(now, betweenPages);
        const deletedReceiptCount = purgedReceiptCount + expiredReceiptCount;

        const compactedRowCount = yield* compactSettledSubagents(now, betweenPages);

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount,
          purgedRowCount,
          compactedRowCount,
          reclaimableBytes,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    return ProjectionMaintenanceV2.of({ pruneEventStore, purgeDeletedThread });
  }),
);
