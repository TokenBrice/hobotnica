import { assistantCitationsToPlainText } from "@hobotnica/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@hobotnica/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export { stripMarkdownLinkTargets as stripSearchLinkTargets } from "@hobotnica/shared/markdownLinks";

// SQLite's ltrim needs the characters matched by isAttachmentOnlyBootstrapPrompt's \s explicitly.
const BOOTSTRAP_PREFIX_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * How a condition reads JSON. One unreadable row must not fail a query over every other row, so
 * queries read `guarded`. Migration 001 creates the triggers with `stored`, so that SQL is frozen.
 */
type JsonRead = (payload: string, path: string) => string;
const stored: JsonRead = (payload, path) => `json_extract(${payload}, '${path}')`;
const guarded: JsonRead = (payload, path) =>
  `CASE WHEN json_valid(${payload}) THEN ${stored(payload, path)} END`;

const nonPlaceholder = (sql: SqlClient.SqlClient, row: string) =>
  sql.literal(`
  CASE
    WHEN substr(json_extract(${row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(${row}.payload_json, '$.text'), 12), '${BOOTSTRAP_PREFIX_WHITESPACE}')
    ELSE json_extract(${row}.payload_json, '$.text')
  END COLLATE BINARY <> '${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''")}'
`);

/** False for a message whose stored row is unreadable. */
export const nonPlaceholderMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql`CASE WHEN json_valid(${sql.literal(`${row}.payload_json`)}) THEN ${nonPlaceholder(sql, row)} ELSE 0 END`;

/**
 * Exclude attachment placeholders, generated notices and subagent threads. ACP subagents
 * rewrite their finished answer while it streams.
 * Migration triggers, backfill, rebuild and scans share this predicate; `row` may be `new`.
 */
const indexedCondition = (sql: SqlClient.SqlClient, row: string, read: JsonRead) =>
  sql`
  ${sql.literal(`
  ${row}.streaming = 0
  AND (
    ${row}.role = 'assistant'
    OR (
      ${row}.role = 'user'
      AND COALESCE(json_extract(${row}.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS subagent_threads
    WHERE subagent_threads.thread_id = ${row}.thread_id
      AND ${read("subagent_threads.payload_json", "$.lineage.relationshipToParent")} = 'subagent'
  )
`)}
  AND ${nonPlaceholder(sql, row)}
`;

/** False for a message whose stored row is unreadable. Thread search drops unreadable threads. */
export const indexedMessageCondition = (sql: SqlClient.SqlClient) =>
  sql`CASE WHEN json_valid(messages.payload_json)
    THEN ${indexedCondition(sql, "messages", guarded)} ELSE 0 END`;

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;

const readableText = (row: string, read: JsonRead) =>
  `COALESCE(${row}.search_text, ${read(`${row}.payload_json`, "$.text")})`;

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed.
export const decodeMarkdownLinkLabel = (label: string) =>
  label.replace(
    /\\([\\*_~&])|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );

/** Preserve ordinary links. Only escaped labels and citations need a separate search_text. */
export const readableSearchText = (text: string) => {
  const plain = assistantCitationsToPlainText(text);
  const parts: string[] = [];
  let copied = 0;
  let open = -1;
  // A failed destination may contain another opener. Reuse its first delimiter
  // until we pass it so even repeated "[x](" scans each character at most twice.
  let destinationEnd = -1;
  const delimiter = /[)\s]/g;
  for (let i = 0; i < plain.length; i++) {
    if (plain[i] === "[" && open < 0) open = i;
    if (plain[i] === "\n") open = -1;
    if (plain[i] !== "]" || open < 0) continue;
    const start = open;
    open = -1;
    if (plain[i + 1] !== "(") continue;
    if (destinationEnd < i + 2) {
      delimiter.lastIndex = i + 2;
      destinationEnd = delimiter.exec(plain)?.index ?? plain.length;
    }
    if (plain[destinationEnd] !== ")") continue;
    const label = plain.slice(start + 1, i);
    const decoded = decodeMarkdownLinkLabel(label);
    if (decoded !== label) {
      parts.push(plain.slice(copied, plain[start - 1] === "!" ? start - 1 : start), decoded);
      copied = destinationEnd + 1;
    }
    i = destinationEnd;
  }
  if (copied === 0) return plain === text ? null : plain;
  parts.push(plain.slice(copied));
  return parts.join("");
};

/** A message's text as it reads, for thread search. */
export const messageSearchText = (sql: SqlClient.SqlClient) =>
  sql.literal(readableText("messages", guarded));

/** What the index stores for a message, so a scan matches the folded query as the index does. */
export const foldedMessageSearchText = (sql: SqlClient.SqlClient) =>
  sql.literal(foldApostrophes(readableText("messages", guarded)));

// What the index stores: a message's readable text with apostrophes folded.
// `hobotnica doctor` can rebuild an old database copy without `search_text`, so
// that falls back to the stored text.
const indexedText = Effect.fn("MessageSearchIndex.indexedText")(function* (
  sql: SqlClient.SqlClient,
  read: JsonRead,
) {
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name = 'search_text'
  `;
  return (row: string) =>
    sql.literal(
      foldApostrophes(
        column.length > 0 ? readableText(row, read) : read(`${row}.payload_json`, "$.text"),
      ),
    );
});

export const createMessageSearchTriggers = Effect.fn("MessageSearchIndex.createTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const text = yield* indexedText(sql, stored);
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN ${indexedCondition(sql, "new", stored)}
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    // Streaming deltas rewrite the row many times a second; skip them until the
    // message settles. Upserts rewrite every column, so re-index only when what
    // the index stores changed; a backfill may write only search_text.
    // Deleting a rowid the index never held is a no-op.
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0)
        AND (
          old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR ${text("old")} IS NOT ${text("new")}
          OR json_extract(old.payload_json, '$.createdBy')
            IS NOT json_extract(new.payload_json, '$.createdBy')
        )
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE ${indexedCondition(sql, "new", stored)}
          AND json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
      END
    `;
  },
);

/**
 * Refills the search index from the messages table. The index is keyed by
 * message rowid, so anything that may renumber or copy rows (VACUUM, a dev
 * database copy) rebuilds it instead of trusting it. A database without the
 * index, or on an SQLite without FTS5 trigrams, is left alone.
 */
export const rebuildMessageSearch = Effect.fn("MessageSearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  const index = yield* sql`
    SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
  `;
  if (index.length === 0) return;
  const text = yield* indexedText(sql, guarded);
  // One transaction: an interrupt between clear and refill would leave an
  // empty index that nothing repairs, since search only checks the table exists.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
        VALUES ('delete-all')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, ${text("messages")}
        FROM orchestration_v2_projection_messages AS messages
        WHERE ${indexedMessageCondition(sql)}
          AND ${sql.literal(guarded("messages.payload_json", "$.text"))} IS NOT NULL
      `;
    }),
  );
});
