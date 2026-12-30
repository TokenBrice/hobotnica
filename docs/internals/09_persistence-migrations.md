# Persistence and migrations

The server keeps orchestration state in one SQLite database (`statev2.sqlite`) in WAL mode, opened
through [`Sqlite.ts`](../../apps/server/src/persistence/Sqlite.ts) with reader and writer workers.
This doc owns schema history, migration authoring, search indexes, and offline maintenance.
Connection and deadlock rules are in [06_orchestration.md](./06_orchestration.md#sqlite-readers-and-the-writer),
and upgrade, backup, and rollback flow is in [07_server-updates.md](./07_server-updates.md).

## Schema history is a clean, gapless list

- **One manifest.** [`Migrations.ts`](../../apps/server/src/persistence/Migrations.ts) lists every
  migration as `[id, name, effect]`, starting at `001_HobotnicaInitial`. File names in
  [`Migrations/`](../../apps/server/src/persistence/Migrations) must match the manifest exactly;
  "registers every migration file" in [`Migrations.test.ts`](../../apps/server/src/persistence/Migrations.test.ts)
  fails on an unregistered, renamed, or skipped file.
- **Recorded history must match position by position.** Before and after migrating, `runMigrations`
  compares each `effect_sql_migrations` row with the manifest entry at the same index. A gap, a
  renamed entry, or an ID unknown to this build fails with `BadState` and the server refuses to open
  the database rather than guessing. Hobotnica does not open legacy T3 databases.
- **One transaction per migration.** Pending migrations run one at a time, so a restart after a long
  index build resumes at the next migration instead of rolling all of them back.
- **The head is readable without the server.** [`databaseMigrationHead.ts`](../../apps/server/src/persistence/databaseMigrationHead.ts)
  reads recorded migrations through a read-only `node:sqlite` handle and exports
  `databaseMigrationHead`, returning the maximum of this build's manifest head and recorded
  migration IDs. [`ServerEnvironment.ts`](../../apps/server/src/environment/ServerEnvironment.ts)
  reports that value as `databaseMigration`, which can exceed this build's head after a newer
  build ran. An unreadable database reports no head instead of a guess.

Migration `016` drops the retired checkpoint tables after `015` settles pending work. It also
removes unused storage and projection columns while preserving the event log and projection JSON.
Returning to a build that expects the retired schema requires restoring a pre-upgrade backup.

## Authoring a migration

1. Add `NNN_Name.ts` under `Migrations/` with the next ID and register it at the end of the manifest.
   Never renumber, rename, reorder, or edit a migration that has shipped.
2. Keep each migration self-contained SQL. Migrations `001`, `005`, and `011` import shared helpers
   (`createMessageSearchTriggers` from [`messageSearchIndex.ts`](../../apps/server/src/orchestration-v2/messageSearchIndex.ts),
   `DEFERRED_COMMAND_MESSAGE_CONDITION` from [`deferredCommandMessage.ts`](../../apps/server/src/orchestration-v2/deferredCommandMessage.ts),
   `upsertRunLedger` from [`RunLedger.ts`](../../apps/server/src/orchestration-v2/RunLedger.ts),
   and `extendedSearchSources` from [`extendedSearchIndex.ts`](../../apps/server/src/orchestration-v2/extendedSearchIndex.ts)),
   so the schema those editable modules name is frozen: changing it needs a new migration.
3. Avoid backfilling large tables at startup. Seed rows for a background backfill instead, as
   migration `011` does ("upgrades seeded migration 010 rows without indexing them at startup").
4. Update the golden schema expectations in
   [`GoldenSchema.test.ts`](../../apps/server/src/persistence/GoldenSchema.test.ts), which checks the
   SQLite version, FTS5 trigram support, every schema trigger, and that each production `INDEXED BY`
   query still runs against a fresh database.
5. Add an upgrade test in `Migrations.test.ts` that seeds the previous schema with realistic rows.

## Full-text search indexes

- **Two index families.** `001` creates `orchestration_v2_message_search`. `011_ExtendedSearchIndex`
  adds, for each extended source (`turn_items` and `subagent_messages`), a search-text column, a
  contentless trigram FTS5 table (`content = ''`, `contentless_delete = 1`), and insert, update, and
  delete triggers keyed by the source row's `rowid`.
- **Rowids are the join key.** Because the extended indexes store no content, anything that can
  renumber source rowids invalidates them. Offline compaction calls `markExtendedSearchDirty` before
  `VACUUM` and rebuilds both families afterward. Reads suppress a dirty index, and startup repairs an
  index left dirty by an interrupted compaction ([`DatabaseMaintenance.test.ts`](../../apps/server/src/persistence/DatabaseMaintenance.test.ts):
  "suppresses stale search rowids after interrupted compaction and repairs them at startup").
- **Extraction is default-deny.** [`extendedSearchIndex.ts`](../../apps/server/src/orchestration-v2/extendedSearchIndex.ts)
  bounds indexed text and indexes only allowlisted item kinds and finalized readable messages. Its
  backfill resumes by rowid around live writes
  ([`extendedSearchIndex.test.ts`](../../apps/server/src/orchestration-v2/extendedSearchIndex.test.ts)).
  Visibility rules: [Full-history MCP search](../../SECURITY.md#full-history-mcp-search).

## Reader connections

Reads that do not need the writer's uncommitted state wrap the whole transaction in
`NodeSqliteClient.readOnly` ([`nodeSqliteClient.ts`](../../apps/server/src/lib/nodeSqliteClient.ts))
so they run on reader workers and never queue behind writes. A write inside a `readOnly`
transaction fails as read-only, `readOnly` inside an existing write transaction stays on the
writer, and a reader worker that cannot start disables the pool so reads fall back to the writer
until a background retry succeeds
([`nodeSqliteClient.test.ts`](../../apps/server/src/lib/nodeSqliteClient.test.ts)). The migration
ledger is rechecked "without a write lock" for the same reason
([`Migrations.test.ts`](../../apps/server/src/persistence/Migrations.test.ts)). Writer AB-BA
deadlock rules live in
[06_orchestration.md](./06_orchestration.md#sqlite-readers-and-the-writer).

## Offline maintenance

- [`DatabaseMaintenance.ts`](../../apps/server/src/persistence/DatabaseMaintenance.ts) compacts only
  while holding the server ownership lock and the database exclusively: it prunes superseded events,
  switches to incremental `auto_vacuum`, marks extended search dirty, runs `VACUUM`, rebuilds both
  search families, and truncates the WAL.
- `hobotnica doctor` offers compaction and runs it only when you select it, or with `--fix` when it is
  recommended (incremental vacuum off or enough reclaimable space).
- a reclaim request left by an earlier version runs once the
  server has closed its SQLite handle ([07_server-updates.md](./07_server-updates.md#server-ownership-and-database-maintenance)).

## Dev database copies

`vp run migrate-dev-db` ([`migrate-dev-db.ts`](../../apps/server/scripts/migrate-dev-db.ts)) builds a
worktree's `.hobotnica/dev` database from a pruned snapshot of an explicit `--source`.

- It refuses `~/.t3`, the shared home database (including through symlinks and hard links), a
  destination held by a running dev server, and an overlapping run that owns the staging files.
- FTS5 virtual tables are recreated from their `CREATE VIRTUAL TABLE` statement while their shadow
  tables (`_data`, `_idx`, `_content`, `_docsize`, `_config`) and contentless rows are skipped. Both
  search families are rebuilt after rows and triggers are copied, then migrations run.
- Enforced by [`migrate-dev-db.test.ts`](../../apps/server/scripts/migrate-dev-db.test.ts).
