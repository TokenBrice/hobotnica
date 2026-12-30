import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import {
  foldedMessageSearchText,
  indexedMessageCondition,
  messageSearchText,
  nonPlaceholderMessageCondition,
  rebuildMessageSearch,
} from "./messageSearchIndex.ts";

const MALFORMED = "{not json";

const seedMessages = Effect.fn("seedMessages")(function* (sql: SqlClient.SqlClient) {
  const insertThread = (threadId: string, lineage: string | null) =>
    sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "project:index",
      title: threadId,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      payload_json: `{"lineage":{"relationshipToParent":${lineage}}}`,
    })}`;
  const insertMessage = (messageId: string, threadId: string, text: string) =>
    sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
      message_id: messageId,
      thread_id: threadId,
      role: "assistant",
      streaming: 0,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      payload_json: `{"text":"${text}"}`,
    })}`;
  yield* insertThread("thread:main", null);
  yield* insertThread("thread:unreadable", null);
  yield* insertThread("thread:subagent", '"subagent"');
  yield* insertMessage("message:first", "thread:main", "dunlin one");
  yield* insertMessage("message:unreadable", "thread:main", "dunlin two");
  yield* insertMessage("message:unreadable-thread", "thread:unreadable", "dunlin three");
  yield* insertMessage("message:subagent", "thread:subagent", "dunlin four");
  yield* insertMessage("message:last", "thread:main", "dunlin five");
  // The triggers read the row they rewrite, so storage damage is simulated without them.
  const triggers = yield* sql<{ name: string }>`
    SELECT name FROM sqlite_schema
    WHERE type = 'trigger' AND tbl_name = 'orchestration_v2_projection_messages'
  `;
  yield* Effect.forEach(triggers, ({ name }) => sql`DROP TRIGGER ${sql(name)}`, { discard: true });
  yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${MALFORMED}
    WHERE message_id = 'message:unreadable'`;
  yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${MALFORMED}
    WHERE thread_id = 'thread:unreadable'`;
});

const indexed = (sql: SqlClient.SqlClient) =>
  sql<{ message_id: string }>`
    SELECT messages.message_id FROM orchestration_v2_message_search
    INNER JOIN orchestration_v2_projection_messages AS messages
      ON messages.rowid = orchestration_v2_message_search.rowid
    WHERE orchestration_v2_message_search MATCH 'dunlin'
    ORDER BY messages.rowid
  `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));

it.effect("a rebuild skips an unreadable message and indexes every other one", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedMessages(sql);
    yield* rebuildMessageSearch(sql);
    assert.deepEqual(yield* indexed(sql), [
      "message:first",
      // Thread search leaves the unreadable thread out; its messages are ready once it reads again.
      "message:unreadable-thread",
      "message:last",
    ]);
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("a rebuild without search_text also skips an unreadable message", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedMessages(sql);
    yield* sql`ALTER TABLE orchestration_v2_projection_messages DROP COLUMN search_text`;
    yield* rebuildMessageSearch(sql);
    assert.deepEqual(yield* indexed(sql), [
      "message:first",
      "message:unreadable-thread",
      "message:last",
    ]);
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("search conditions read an unreadable message as no match instead of failing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedMessages(sql);
    const rows = yield* sql`
      SELECT ${indexedMessageCondition(sql)} AS indexed,
        ${nonPlaceholderMessageCondition(sql)} AS shown,
        ${messageSearchText(sql)} AS text,
        ${foldedMessageSearchText(sql)} AS folded
      FROM orchestration_v2_projection_messages AS messages
      WHERE messages.message_id IN ('message:first', 'message:unreadable')
      ORDER BY messages.rowid
    `;
    assert.deepEqual(rows, [
      { indexed: 1, shown: 1, text: "dunlin one", folded: "dunlin one" },
      { indexed: 0, shown: 0, text: null, folded: null },
    ]);
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);
