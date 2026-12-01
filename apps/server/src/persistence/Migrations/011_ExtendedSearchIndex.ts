import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { extendedSearchSources } from "../../orchestration-v2/extendedSearchIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const { table, column, index } of extendedSearchSources) {
    yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN ${sql(column)} TEXT`;
    yield* sql`
      CREATE VIRTUAL TABLE ${sql(index)} USING fts5(
        text, content = '', contentless_delete = 1,
        tokenize = 'trigram remove_diacritics 1'
      )
    `;
    yield* sql`
      CREATE TRIGGER ${sql(`${index}_insert`)}
      AFTER INSERT ON ${sql(table)}
      WHEN new.${sql(column)} <> ''
      BEGIN
        INSERT INTO ${sql(index)} (rowid, text) VALUES (new.rowid, new.${sql(column)});
      END
    `;
    yield* sql`
      CREATE TRIGGER ${sql(`${index}_update`)}
      AFTER UPDATE OF ${sql(column)} ON ${sql(table)}
      WHEN old.${sql(column)} IS NOT new.${sql(column)}
      BEGIN
        DELETE FROM ${sql(index)} WHERE rowid = old.rowid AND old.${sql(column)} <> '';
        INSERT INTO ${sql(index)} (rowid, text)
        SELECT new.rowid, new.${sql(column)} WHERE new.${sql(column)} <> '';
      END
    `;
    yield* sql`
      CREATE TRIGGER ${sql(`${index}_delete`)}
      AFTER DELETE ON ${sql(table)}
      WHEN old.${sql(column)} <> ''
      BEGIN
        DELETE FROM ${sql(index)} WHERE rowid = old.rowid;
      END
    `;
  }
  yield* sql`
    CREATE TABLE orchestration_v2_extended_search_backfill (
      source TEXT PRIMARY KEY CHECK (source IN ('turn_items', 'subagent_messages')),
      cursor_rowid INTEGER NOT NULL DEFAULT 0 CHECK (cursor_rowid >= 0),
      high_water_rowid INTEGER CHECK (high_water_rowid >= cursor_rowid),
      needs_reset INTEGER NOT NULL DEFAULT 0 CHECK (needs_reset IN (0, 1))
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO orchestration_v2_extended_search_backfill (source)
    VALUES ('turn_items'), ('subagent_messages')
  `;
});
