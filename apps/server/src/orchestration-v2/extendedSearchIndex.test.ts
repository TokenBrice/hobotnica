import { assert, it } from "@effect/vitest";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@hobotnica/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import {
  extendedSearchBackfillPage,
  extractActivitySearchText,
  extractSubagentSearchText,
  isSearchSubagent,
  runExtendedSearchBackfill,
} from "./extendedSearchIndex.ts";

it("bounds Unicode activity text before it reaches SQLite", () => {
  const plan = (markdown: unknown) =>
    extractActivitySearchText({
      type: "proposed_plan",
      status: "completed",
      streaming: false,
      markdown,
    });
  assert.equal(plan("pre\0post\ud800last\udfffword"), "pre post last word");
  assert.equal(plan("‘what’s next’"), "'what's next'");
  const capped = plan("🦉".repeat(1100));
  assert.equal(capped, "🦉".repeat(1024));
  assert.equal(Buffer.byteLength(capped!), 4096);
  assert.isNull(plan("\0\ud800 "));
  assert.isNull(plan({ text: "private" }));
  assert.isNull(extractActivitySearchText(["proposed_plan"]));
  assert.isNull(
    extractActivitySearchText({
      type: "proposed_plan",
      streaming: true,
      status: "completed",
      markdown: "draft",
    }),
  );

  const steps = Array.from({ length: 64 }, () => ({ text: "step", title: "private" }));
  assert.equal(
    extractActivitySearchText({
      type: "todo_list",
      status: "completed",
      explanation: "explain",
      steps: [...steps, { text: "overflow" }],
    }),
    `explain${" step".repeat(64)}`,
  );
  assert.equal(
    extractActivitySearchText({
      type: "file_change",
      status: "completed",
      fileName: "main.ts",
      changes: [null, { path: "new.ts", oldPath: "old.ts", content: "secret" }],
      diffStr: "patch secret",
      oldStr: "private",
      newStr: "private",
    }),
    "main.ts new.ts old.ts",
  );
});

it("indexes only typed error and command metadata and denies other turn item kinds", () => {
  assert.equal(
    extractActivitySearchText({
      type: "error",
      status: "failed",
      failure: { class: "provider_error", code: "oom_kill", message: "private" },
    }),
    "provider_error oom_kill",
  );
  assert.equal(
    extractActivitySearchText({
      type: "error",
      status: "failed",
      failure: { class: "transport_error", code: "connection_lost", message: "private" },
    }),
    "transport_error connection_lost",
  );
  assert.equal(
    extractActivitySearchText({
      type: "error",
      status: "failed",
      failure: { class: "provider_error", code: "429", message: "private" },
    }),
    "provider_error 429",
  );
  assert.equal(
    extractActivitySearchText({
      type: "error",
      status: "failed",
      failure: { class: "provider_error", code: "arbitrary secret", message: "private" },
    }),
    "provider_error",
  );
  assert.isNull(
    extractActivitySearchText({
      type: "error",
      status: "failed",
      failure: { class: "private", code: "oom_kill" },
    }),
  );
  assert.equal(
    extractActivitySearchText({
      type: "command_execution",
      status: "failed",
      exitCode: 1,
      input: "private",
      output: "private",
      title: "private",
    }),
    "Command failed, exit code 1",
  );
  assert.equal(
    extractActivitySearchText({
      type: "command_execution",
      status: "completed",
      exitCode: "private",
    }),
    "Command completed",
  );
  for (const type of [
    "dynamic_tool",
    "html_render",
    "reasoning",
    "secret_request",
    "approval_request",
    "user_input_request",
    "diff",
    "user_message",
    "assistant_message",
    "feedback",
    "link",
    "command",
  ]) {
    assert.isNull(
      extractActivitySearchText({
        type,
        status: "completed",
        text: "private",
        title: "private",
        toolName: "html_render",
        input: { private: "secret" },
        questionAnswer: { text: "private" },
        attachments: ["private"],
      }),
      type,
    );
  }
});

it("requires child classification and indexes only readable finalized messages", () => {
  assert.isFalse(isSearchSubagent({ lineage: {}, delegatedFrom: null }));
  assert.isFalse(isSearchSubagent({ lineage: {} }));
  assert.isTrue(
    isSearchSubagent({ lineage: { relationshipToParent: "subagent" }, delegatedFrom: null }),
  );
  assert.isTrue(isSearchSubagent({ delegatedFrom: { threadId: "parent" } }));
  const answer = {
    role: "assistant",
    streaming: false,
    text: "See [\\_init\\_.py](file.py)\0today",
  };
  assert.equal(extractSubagentSearchText(answer, true), "See _init_.py today");
  assert.equal(
    extractSubagentSearchText(
      { ...answer, text: "[Read this](https://example.test/private)" },
      true,
    ),
    "Read this",
  );
  assert.isNull(extractSubagentSearchText(answer, false));
  assert.isNull(extractSubagentSearchText({ ...answer, streaming: true }, true));
  assert.isNull(extractSubagentSearchText({ ...answer, role: "user", createdBy: "agent" }, true));
  assert.isNull(
    extractSubagentSearchText(
      { ...answer, text: `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}` },
      true,
    ),
  );
  assert.equal(
    extractSubagentSearchText(
      {
        ...answer,
        role: "user",
        createdBy: "user",
        id: "async-answer:ready",
        text: "readable response",
        attachments: [{ text: "private" }],
      },
      true,
    ),
    "readable response",
  );
});

it.effect("resumes committed pages around live inserts, edits, deletes, and rowid gaps", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      WITH RECURSIVE ids(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM ids WHERE id < 66)
      INSERT INTO orchestration_v2_projection_turn_items
        (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      SELECT id, 'item-' || id, 'thread', id, 'file_change', 'completed', '2026-01-01',
        json_object('type', 'file_change', 'status', 'completed', 'fileName', 'historical')
      FROM ids
    `;
    const page = extendedSearchBackfillPage(sql);
    yield* sql`
      CREATE TRIGGER interrupt_backfill_page BEFORE UPDATE OF extended_search_text
      ON orchestration_v2_projection_turn_items WHEN new.rowid = 32
      BEGIN SELECT RAISE(ABORT, 'backfill interrupted'); END
    `;
    assert.isTrue(yield* page.pipe(Effect.isFailure));
    assert.deepEqual(yield* sql`SELECT rowid FROM orchestration_v2_turn_item_search`, []);
    assert.deepEqual(
      yield* sql`SELECT cursor_rowid FROM orchestration_v2_extended_search_backfill WHERE source = 'turn_items'`,
      [{ cursor_rowid: 0 }],
    );
    yield* sql`DROP TRIGGER interrupt_backfill_page`;
    assert.isTrue(yield* page);
    const state = sql`SELECT cursor_rowid, high_water_rowid FROM orchestration_v2_extended_search_backfill
      WHERE source = 'turn_items'`;
    assert.deepEqual(yield* state, [{ cursor_rowid: 64, high_water_rowid: 66 }]);

    yield* sql`
      UPDATE orchestration_v2_projection_turn_items
      SET extended_search_text = 'edited', payload_json = json_set(payload_json, '$.fileName', 'edited')
      WHERE rowid IN (1, 65)
    `;
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE rowid IN (2, 66)`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, extended_search_text)
      VALUES (70, 'new', 'thread', 70, 'file_change', 'completed', '2026-01-01',
        '{"type":"file_change","status":"completed","fileName":"inserted"}', 'inserted')
    `;
    yield* runExtendedSearchBackfill();
    assert.deepEqual(yield* state, [{ cursor_rowid: 66, high_water_rowid: 66 }]);
    const matching = (query: string) => sql`
      SELECT rowid FROM orchestration_v2_turn_item_search
      WHERE orchestration_v2_turn_item_search MATCH ${query} ORDER BY rowid
    `;
    assert.deepEqual(yield* matching("edited"), [{ rowid: 1 }, { rowid: 65 }]);
    assert.deepEqual(yield* matching("inserted"), [{ rowid: 70 }]);
    assert.lengthOf(yield* matching("historical"), 62);
    assert.isFalse(yield* page);
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET extended_search_text = extended_search_text`;
    assert.lengthOf(yield* matching("historical"), 62);
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("advances past large denied tool rows without returning their payloads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      SELECT id, 'tool-' || id, 'thread', id, 'dynamic_tool', 'completed', '2026-01-01',
        json_object('type', 'dynamic_tool', 'status', 'completed', 'output', ${"x".repeat(10 * 1024 * 1024)})
      FROM (SELECT 1 AS id UNION ALL SELECT 64)
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES (65, 'plan', 'thread', 65, 'proposed_plan', 'completed', '2026-01-01',
        '{"type":"proposed_plan","status":"completed","streaming":false,"markdown":"[indexed label](privateurl)"}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      SELECT id, 'command-' || id, 'thread', id, 'command_execution', 'completed', '2026-01-01',
        json_object('type', 'command_execution', 'status', 'completed', 'exitCode', 0,
          'output', ${"y".repeat(5 * 1024 * 1024)})
      FROM (SELECT 66 AS id UNION ALL SELECT 67)
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES (68, 'oversized-plan', 'thread', 68, 'proposed_plan', 'completed', '2026-01-01',
        json_object('type', 'proposed_plan', 'status', 'completed', 'streaming', json('false'),
          'markdown', ${`[oversized\\_label](https://example.test/(v1)/oversizedsecret/${"z".repeat(10 * 1024 * 1024)})`}))
    `;
    let checkedPayloadQuery = false;
    const page = extendedSearchBackfillPage(sql).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const [query, params] = statement.compile();
        if (!query.includes('FROM "orchestration_v2_projection_turn_items" AS source_row')) {
          return Effect.succeed(statement);
        }
        checkedPayloadQuery = true;
        return Effect.succeed(
          sql.unsafe(
            `SELECT * FROM (${query}) WHERE CASE WHEN rowid IN (1, 64) AND payload_json IS NOT NULL
            THEN json_extract('unexpected denied payload', '$')
            WHEN rowid IN (66, 67) AND json_type(payload_json, '$.output') IS NOT NULL
            THEN json_extract('unexpected command output', '$')
            WHEN rowid = 68 AND octet_length(COALESCE(payload_json, '')) > 131072
            THEN json_extract('unexpected oversized projected plan', '$')
            ELSE 1 END`,
            params,
          ),
        );
      }),
    );
    assert.isTrue(yield* page);
    assert.isTrue(checkedPayloadQuery);
    const cursor = sql`SELECT cursor_rowid FROM orchestration_v2_extended_search_backfill WHERE source = 'turn_items'`;
    assert.deepEqual(yield* cursor, [{ cursor_rowid: 66 }]);
    assert.isTrue(yield* page);
    assert.deepEqual(yield* cursor, [{ cursor_rowid: 67 }]);
    assert.isTrue(yield* page);
    assert.deepEqual(yield* cursor, [{ cursor_rowid: 68 }]);
    assert.isFalse(yield* page);
    assert.deepEqual(
      yield* sql`SELECT rowid FROM orchestration_v2_turn_item_search ORDER BY rowid`,
      [{ rowid: 65 }, { rowid: 66 }, { rowid: 67 }, { rowid: 68 }],
    );
    assert.deepEqual(
      yield* sql`SELECT rowid FROM orchestration_v2_turn_item_search
        WHERE orchestration_v2_turn_item_search MATCH 'indexed'`,
      [{ rowid: 65 }],
    );
    assert.deepEqual(
      yield* sql`SELECT rowid FROM orchestration_v2_turn_item_search
        WHERE orchestration_v2_turn_item_search MATCH 'oversized_label'`,
      [{ rowid: 68 }],
    );
    assert.deepEqual(
      yield* sql`SELECT rowid FROM orchestration_v2_turn_item_search
        WHERE orchestration_v2_turn_item_search MATCH 'privateurl'`,
      [],
    );
    assert.deepEqual(
      yield* sql`SELECT rowid FROM orchestration_v2_turn_item_search
        WHERE orchestration_v2_turn_item_search MATCH 'oversizedsecret'`,
      [],
    );
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("repairs completed activity indexes containing curly apostrophes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, extended_search_text)
      VALUES (1, 'file', 'thread', 1, 'file_change', 'completed', '2026-01-01',
        '{"type":"file_change","status":"completed","fileName":"team’s.ts"}', 'team’s.ts')
    `;
    yield* sql`UPDATE orchestration_v2_extended_search_backfill
      SET cursor_rowid = 1, high_water_rowid = 1 WHERE source = 'turn_items'`;
    yield* runExtendedSearchBackfill();
    assert.deepEqual(
      yield* sql`SELECT rowid FROM orchestration_v2_turn_item_search
      WHERE orchestration_v2_turn_item_search MATCH '"team''s"'`,
      [{ rowid: 1 }],
    );
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("indexes the same text live, on backfill and after a rebuild", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const url = `https://example.com/${"segment/".repeat(4_000)}`;
    const sources = {
      "url past the cut": `[Label](${url}) after the link`,
      "text past the cut": `${"word ".repeat(5_000)}tail`,
      "nul and lone surrogate": "before\0after \ud800 end",
      "emoji at the cut": "🦉".repeat(17_000),
      quotes: 'team’s "quoted" \\u0000 text',
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, created_at, updated_at, payload_json)
      VALUES ('child', 'project', 'child', '2026-01-01', '2026-01-01',
        '{"lineage":{"relationshipToParent":"subagent"}}')
    `;
    const expected: Array<readonly [string, string | null]> = [];
    for (const [name, source] of Object.entries(sources)) {
      const plan = {
        type: "proposed_plan",
        status: "completed",
        streaming: false,
        markdown: source,
      };
      const reply = { role: "assistant", streaming: false, createdBy: "agent", text: source };
      expected.push([`plan ${name}`, extractActivitySearchText(plan)]);
      expected.push([`reply ${name}`, extractSubagentSearchText(reply, true)]);
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${`plan ${name}`}, 'child', 1, 'proposed_plan', 'completed', '2026-01-01',
          ${JSON.stringify(plan)})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${`reply ${name}`}, 'child', 'assistant', 0, '2026-01-01', '2026-01-01',
          ${JSON.stringify(reply)})
      `;
    }
    const indexed = Effect.map(
      sql<{ id: string; text: string | null }>`
        SELECT turn_item_id AS id, extended_search_text AS text
          FROM orchestration_v2_projection_turn_items
        UNION ALL
        SELECT message_id, subagent_search_text FROM orchestration_v2_projection_messages
      `,
      (rows) => new Map(rows.map((row) => [row.id, row.text])),
    );
    yield* runExtendedSearchBackfill();
    assert.deepEqual(yield* indexed, new Map(expected));
    yield* sql`UPDATE orchestration_v2_extended_search_backfill SET needs_reset = 1`;
    yield* runExtendedSearchBackfill();
    assert.deepEqual(yield* indexed, new Map(expected));
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("backfills the readable threads beside an unreadable one", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of ["unreadable", "child"]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, created_at, updated_at, payload_json)
        VALUES (${id}, 'project', ${id}, '2026-01-01', '2026-01-01',
          '{"lineage":{"relationshipToParent":"subagent"}}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${id}, ${id}, 'assistant', 0, '2026-01-01', '2026-01-01',
          '{"role":"assistant","streaming":false,"createdBy":"agent","text":"sanderling"}')
      `;
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{not json'
      WHERE thread_id = 'unreadable'`;
    yield* runExtendedSearchBackfill();
    assert.deepEqual(
      yield* sql`SELECT message_id FROM orchestration_v2_projection_messages
        WHERE subagent_search_text IS NOT NULL`,
      [{ message_id: "child" }],
    );
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);
