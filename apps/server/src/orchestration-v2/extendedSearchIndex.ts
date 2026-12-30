import {
  OrchestrationV2ProviderFailureClass,
  OrchestratorMcpActivityKind,
  type ThreadId,
} from "@hobotnica/contracts";
import { assistantCitationsToPlainText } from "@hobotnica/shared/assistantCitations";
import { isAttachmentOnlyBootstrapPrompt } from "@hobotnica/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import { foldSearchApostrophes } from "../lib/paletteSearch.ts";
import {
  decodeMarkdownLinkLabel,
  nonPlaceholderMessageCondition,
  rebuildMessageSearch,
  stripSearchLinkTargets,
} from "./messageSearchIndex.ts";

type ActivityKind = typeof OrchestratorMcpActivityKind.Type;

const maxCodePoints = 1024;
const maxEntries = 64;
/** Live writes, backfill and rebuild all index only this much of a source, so they agree. */
const maxSourceCodePoints = 16 * 1024;
const maxProjectedEntryChars = 2048;
const backfillMarker = "extended-search-source-prefix";
const backfillPageSize = 64;
const backfillPageBytes = 8 * 1024 * 1024;
const failureClasses = new Set<unknown>(OrchestrationV2ProviderFailureClass.literals);
const failureCodes = new Set<unknown>([
  "oom_kill",
  "QUOTA_EXHAUSTED",
  "RESOURCE_EXHAUSTED",
  "max_turn_requests",
  "INVALID_THINKING_SIGNATURE",
  "VALIDATION_REQUIRED",
  "429",
  "connection_lost",
]);

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};

function parsePayload(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function isSearchSubagent(payload: unknown) {
  const thread = record(payload);
  return record(thread.lineage).relationshipToParent === "subagent" || thread.delegatedFrom != null;
}

function searchText(parts: ReadonlyArray<unknown>) {
  const characters: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0) continue;
    if (characters.length > 0) characters.push(" ");
    for (const character of part) {
      if (characters.length === maxCodePoints) break;
      const unit = character.charCodeAt(0);
      characters.push(
        character === "\0" || (character.length === 1 && unit >= 0xd800 && unit <= 0xdfff)
          ? " "
          : character,
      );
    }
    if (characters.length === maxCodePoints) break;
  }
  // One well-formed Unicode code point occupies at most four UTF-8 bytes.
  return foldSearchApostrophes(characters.join("").trim()) || null;
}

const entries = (value: unknown) =>
  Array.isArray(value) ? (value as unknown[]).slice(0, maxEntries).map(record) : [];

export function activityKind(type: unknown): ActivityKind | null {
  if (type === "command_execution") return "command";
  return (
    OrchestratorMcpActivityKind.literals.find((kind) => kind !== "command" && kind === type) ?? null
  );
}

/** The source prefix the index reads, and whether it was cut. */
function sourcePrefix(source: string) {
  if (source.length <= maxSourceCodePoints) return { prefix: source, truncated: false };
  let end = 0;
  for (let count = 0; count < maxSourceCodePoints && end < source.length; count += 1) {
    end += source.codePointAt(end)! > 0xffff ? 2 : 1;
  }
  return { prefix: source.slice(0, end), truncated: end < source.length };
}

function sanitizeMarkdownForSearch(source: string, toPlainText = (text: string) => text) {
  const { prefix, truncated } = sourcePrefix(source);
  let stripped = stripSearchLinkTargets(toPlainText(prefix), decodeMarkdownLinkLabel);
  if (truncated) {
    // Drop any inline destination cut off by the source cap before it could close.
    const unclosedDestination = stripped.lastIndexOf("](");
    if (unclosedDestination >= 0) {
      const opener = stripped.lastIndexOf("[", unclosedDestination);
      const label =
        opener >= 0 ? decodeMarkdownLinkLabel(stripped.slice(opener + 1, unclosedDestination)) : "";
      const prefixEnd = opener > 0 && stripped[opener - 1] === "!" ? opener - 1 : opener;
      stripped =
        prefixEnd >= 0
          ? stripped.slice(0, prefixEnd) + label
          : stripped.slice(0, unclosedDestination);
    }
  }
  return stripped;
}

export function extractActivitySearchText(payload: unknown): string | null {
  const item = record(payload);
  const status = item.status;
  if (
    status !== "completed" &&
    status !== "failed" &&
    status !== "cancelled" &&
    status !== "interrupted"
  ) {
    return null;
  }
  switch (activityKind(item.type)) {
    case "proposed_plan":
      return item.streaming === false && typeof item.markdown === "string"
        ? searchText([sanitizeMarkdownForSearch(item.markdown)])
        : null;
    case "todo_list":
      return searchText([item.explanation, ...entries(item.steps).map((step) => step.text)]);
    case "file_change":
      return searchText([
        item.fileName,
        ...entries(item.changes).flatMap((change) => [change.path, change.oldPath]),
      ]);
    case "error": {
      const failure = record(item.failure);
      return failureClasses.has(failure.class)
        ? searchText([failure.class, failureCodes.has(failure.code) ? failure.code : null])
        : null;
    }
    case "command":
      return typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode)
        ? `Command ${status}, exit code ${item.exitCode}`
        : `Command ${status}`;
    default:
      return null;
  }
}

export function extractSubagentSearchText(payload: unknown, subagent: boolean): string | null {
  const message = record(payload);
  if (
    !subagent ||
    message.streaming !== false ||
    (message.role !== "assistant" &&
      (message.role !== "user" || (message.createdBy ?? "user") !== "user")) ||
    typeof message.text !== "string" ||
    isAttachmentOnlyBootstrapPrompt(message.text)
  ) {
    return null;
  }
  return searchText([sanitizeMarkdownForSearch(message.text, assistantCitationsToPlainText)]);
}

export const extendedSearchSources = [
  {
    source: "turn_items",
    table: "orchestration_v2_projection_turn_items",
    column: "extended_search_text",
    index: "orchestration_v2_turn_item_search",
  },
  {
    source: "subagent_messages",
    table: "orchestration_v2_projection_messages",
    column: "subagent_search_text",
    index: "orchestration_v2_subagent_message_search",
  },
] as const;

export const readSearchSubagent = Effect.fn("ExtendedSearchIndex.readSearchSubagent")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [thread] = yield* sql<{ payload_json: string }>`
    SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
  `;
  return thread !== undefined && isSearchSubagent(parsePayload(thread.payload_json));
});

export const reconcileSubagentSearch = Effect.fn("ExtendedSearchIndex.reconcileSubagentSearch")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, subagent: boolean) {
    if (!subagent) {
      yield* sql`
        UPDATE orchestration_v2_projection_messages SET subagent_search_text = NULL
        WHERE thread_id = ${threadId} AND subagent_search_text IS NOT NULL
      `;
      return;
    }
    const messages = yield* sql<{ rowid: number; payload_json: string }>`
      SELECT rowid, payload_json FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND streaming = 0
    `;
    for (const message of messages) {
      const text = extractSubagentSearchText(parsePayload(message.payload_json), true);
      if (text === null) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_messages SET subagent_search_text = ${text}
        WHERE rowid = ${message.rowid}
      `;
    }
  },
);

const reset = Effect.fn("ExtendedSearchIndex.reset")(function* (sql: SqlClient.SqlClient) {
  for (const { index } of extendedSearchSources) {
    yield* sql`INSERT INTO ${sql(index)} (${sql(index)}) VALUES ('delete-all')`;
  }
  yield* sql`
    UPDATE orchestration_v2_extended_search_backfill
    SET cursor_rowid = 0, high_water_rowid = NULL
  `;
});

const clearDirtyFlag = (sql: SqlClient.SqlClient) => sql`
  UPDATE orchestration_v2_extended_search_backfill SET needs_reset = 0 WHERE needs_reset = 1
`;

const fillPage = Effect.fn("ExtendedSearchIndex.fillPage")(function* (sql: SqlClient.SqlClient) {
  for (const { source, table } of extendedSearchSources) {
    yield* sql`
      UPDATE orchestration_v2_extended_search_backfill
      SET high_water_rowid = (SELECT COALESCE(MAX(rowid), 0) FROM ${sql(table)})
      WHERE source = ${source} AND high_water_rowid IS NULL
    `;
  }
  for (const { source, table, column, index } of extendedSearchSources) {
    const [state] = yield* sql<{ cursor_rowid: number; high_water_rowid: number }>`
      SELECT cursor_rowid, high_water_rowid FROM orchestration_v2_extended_search_backfill
      WHERE source = ${source} AND cursor_rowid < high_water_rowid
    `;
    if (state === undefined) continue;

    const activity = source === "turn_items";
    const eligible = activity
      ? sql`source_row.type IN ('proposed_plan', 'todo_list', 'file_change', 'error', 'command_execution')
          AND source_row.status IN ('completed', 'failed', 'cancelled', 'interrupted')`
      : sql`source_row.streaming = 0 AND source_row.role IN ('assistant', 'user')
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS threads
            WHERE threads.thread_id = source_row.thread_id
              AND CASE WHEN json_valid(threads.payload_json) THEN
                threads.payload_json ->> '$.lineage.relationshipToParent' = 'subagent'
                  OR threads.payload_json ->> '$.delegatedFrom' IS NOT NULL
                ELSE 0 END
          )`;
    const payload = sql`source_row.payload_json`;
    const eligiblePayload = activity
      ? sql`(source_row.type <> 'proposed_plan' OR json_type(${payload}, '$.streaming') = 'false')`
      : sql`json_type(${payload}, '$.streaming') = 'false'
          AND (source_row.role = 'assistant' OR COALESCE(${payload} ->> '$.createdBy', 'user') = 'user')
          AND ${nonPlaceholderMessageCondition(sql, "source_row")}`;
    // The extractor cuts the source, so it gets one character more than it keeps. SQLite text
    // functions stop at a NUL and mangle lone surrogates; both are escaped in JSON, so such a
    // string is passed whole.
    const bounded = (value: Statement.Fragment, path: string, max: number) =>
      sql`CASE WHEN json_type(${value}, ${path}) = 'text' THEN
        CASE WHEN instr(${value} -> ${path}, '\\u0') > 0 OR instr(${value} -> ${path}, '\\ud') > 0
          THEN ${value} -> ${path}
          ELSE json_quote(substr(${value} ->> ${path}, 1, ${max + 1})) END
        ELSE json('null') END`;
    const entry = sql`value`;
    const projected = activity
      ? sql`CASE source_row.type
          WHEN 'proposed_plan' THEN json_object('type', source_row.type, 'status', source_row.status,
            'streaming', ${payload} -> '$.streaming',
            'markdown', json(${bounded(payload, "$.markdown", maxSourceCodePoints)}))
          WHEN 'todo_list' THEN json_object('type', source_row.type, 'status', source_row.status,
            'explanation', json(${bounded(payload, "$.explanation", maxProjectedEntryChars)}),
            'steps', (
              SELECT json_group_array(json_object(
                'text', json(${bounded(entry, "$.text", maxProjectedEntryChars)})))
              FROM (SELECT value FROM json_each(${payload}, '$.steps')
                WHERE type = 'object' AND key < ${maxEntries})
            ))
          WHEN 'file_change' THEN json_object('type', source_row.type, 'status', source_row.status,
            'fileName', json(${bounded(payload, "$.fileName", maxProjectedEntryChars)}),
            'changes', (
              SELECT json_group_array(json_object(
                'path', json(${bounded(entry, "$.path", maxProjectedEntryChars)}),
                'oldPath', json(${bounded(entry, "$.oldPath", maxProjectedEntryChars)})))
              FROM (SELECT value FROM json_each(${payload}, '$.changes')
                WHERE type = 'object' AND key < ${maxEntries})
            ))
          WHEN 'error' THEN json_object('type', source_row.type, 'status', source_row.status,
            'failure', json_object('class', ${payload} -> '$.failure.class', 'code', ${payload} -> '$.failure.code'))
          WHEN 'command_execution' THEN json_object('type', source_row.type, 'status', source_row.status,
            'exitCode', ${payload} -> '$.exitCode')
        END`
      : sql`json_object('role', source_row.role, 'streaming', ${payload} -> '$.streaming',
          'createdBy', ${payload} -> '$.createdBy',
          'text', json(${bounded(payload, "$.text", maxSourceCodePoints)}))`;
    const rows = yield* sql<{
      rowid: number;
      payload_json: string | null;
      search_text: string | null;
    }>`
      WITH page AS MATERIALIZED (
        SELECT source_row.rowid,
          CASE WHEN ${eligible} AND json_valid(${payload}) THEN
            CASE WHEN ${eligiblePayload} THEN octet_length(${payload}) ELSE 0 END
          ELSE 0 END AS bytes
        FROM ${sql(table)} AS source_row
        WHERE source_row.rowid > ${state.cursor_rowid} AND source_row.rowid <= ${state.high_water_rowid}
        ORDER BY source_row.rowid LIMIT ${backfillPageSize}
      ), budget AS (
        SELECT rowid, bytes, SUM(bytes) OVER (ORDER BY rowid) AS total FROM page
      )
      SELECT budget.rowid, source_row.${sql(column)} AS search_text,
        CASE WHEN budget.bytes > 0 THEN ${projected} END AS payload_json
      FROM budget JOIN ${sql(table)} AS source_row ON source_row.rowid = budget.rowid
      -- Isolate oversized rows while projected SQL slices cap bytes returned to Node.
      WHERE total <= ${backfillPageBytes} OR total = bytes
      ORDER BY budget.rowid
    `;
    for (const row of rows) {
      const payload = row.payload_json === null ? null : parsePayload(row.payload_json);
      const searchText = activity
        ? extractActivitySearchText(payload)
        : extractSubagentSearchText(payload, true);
      if (row.search_text !== searchText) {
        yield* sql`UPDATE ${sql(table)} SET ${sql(column)} = ${searchText} WHERE rowid = ${row.rowid}`;
      } else if (searchText !== null) {
        // VACUUM leaves the materialized text intact while invalidating the FTS rowids.
        yield* sql`
          INSERT INTO ${sql(index)} (rowid, text)
          SELECT ${row.rowid}, ${searchText}
          WHERE NOT EXISTS (SELECT 1 FROM ${sql(index)} WHERE rowid = ${row.rowid})
        `;
      }
    }
    yield* sql`
      UPDATE orchestration_v2_extended_search_backfill
      SET cursor_rowid = ${rows.at(-1)?.rowid ?? state.high_water_rowid}
      WHERE source = ${source}
    `;
    return true;
  }
  return false;
});

export const extendedSearchBackfillPage = (sql: SqlClient.SqlClient) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const [state] = yield* sql<{ dirty: number; current: number }>`
        SELECT EXISTS (SELECT 1 FROM orchestration_v2_extended_search_backfill
          WHERE needs_reset = 1) AS dirty,
          EXISTS (SELECT 1 FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${backfillMarker}) AS current
      `;
      // Revisit every source once on upgrade, including live inserts beyond the old high water.
      // Existing FTS rows stay available until their replacement commits with each page.
      if (!state!.current) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata
            (projection_name, schema_version, last_sequence, updated_at)
          VALUES (${backfillMarker}, 1, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        `;
        yield* sql`UPDATE orchestration_v2_extended_search_backfill
          SET cursor_rowid = 0, high_water_rowid = NULL`;
      }
      if (state!.dirty) {
        yield* rebuildMessageSearch(sql);
        yield* reset(sql);
        yield* clearDirtyFlag(sql);
      }
      return yield* fillPage(sql);
    }),
  );

export const runExtendedSearchBackfill = Effect.fn("ExtendedSearchIndex.backfill")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const page = extendedSearchBackfillPage(sql).pipe(
    Effect.retry({
      while: (error) => error.reason._tag === "LockTimeoutError",
      schedule: Schedule.spaced("1 second"),
    }),
  );
  let indexed = false;
  while (yield* page) {
    indexed = true;
    yield* Effect.yieldNow;
  }
  if (!indexed) return;
  const unreadable = yield* sql<{ thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads WHERE NOT json_valid(payload_json)
  `.pipe(NodeSqliteClient.readOnly);
  if (unreadable.length > 0) {
    yield* Effect.logWarning("Search left out threads whose stored row is unreadable", {
      threadIds: unreadable.map((row) => row.thread_id),
    });
  }
});

const exists = (sql: SqlClient.SqlClient) => sql`
  SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_extended_search_backfill'
`;

export const markExtendedSearchDirty = Effect.fn("ExtendedSearchIndex.markDirty")(function* (
  sql: SqlClient.SqlClient,
) {
  if ((yield* exists(sql)).length === 0) return;
  yield* sql`UPDATE orchestration_v2_extended_search_backfill SET needs_reset = 1`;
});

export const rebuildExtendedSearch = Effect.fn("ExtendedSearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  if ((yield* exists(sql)).length === 0) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* reset(sql);
      while (yield* fillPage(sql)) yield* Effect.yieldNow;
      yield* clearDirtyFlag(sql);
    }),
  );
});
