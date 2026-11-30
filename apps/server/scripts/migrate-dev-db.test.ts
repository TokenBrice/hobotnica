import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import { runMigrations } from "../src/persistence/Migrations.ts";
import { holdServerOwnershipLock } from "../src/serverOwnership.ts";
import * as NodeSqliteClient from "@hobotnica/shared/nodeSqliteClient";
import { dropResumableFamilies, runMigrateDevDb } from "./migrate-dev-db.ts";

const account = vi.hoisted(() => ({ home: undefined as string | null | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  return {
    ...os,
    userInfo: () => {
      if (account.home === null) throw new Error("OS account lookup failed");
      const info = os.userInfo();
      return account.home === undefined ? info : { ...info, homedir: account.home };
    },
  };
});

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

const createFixtureSource = Effect.fn("createMigrateDevDbFixtureSource")(function* (
  baseDir: string,
  toMigrationInclusive?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.sqlite");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* withDatabase(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive });

      const scripts = JSON.stringify([
        { id: "lint", name: "Lint", command: "vp lint", icon: "lint", runOnWorktreeCreate: false },
        {
          id: "teardown",
          name: "Teardown",
          command: "./teardown",
          icon: "configure",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ]);
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
        VALUES
        ('project-kept', 'Kept', '/tmp/kept', ${scripts}, '2026-08-01', '2026-08-01', NULL),
        ('project-deleted', 'Deleted', '/tmp/deleted', '[]', '2026-08-01', '2026-08-02', '2026-08-02')`;

      const forkPayload =
        '{"lineage":{"parentThreadId":"stopped-thread","relationshipToParent":"fork","rootThreadId":"stopped-thread"}}';
      const subagentPayload =
        '{"lineage":{"parentThreadId":"subagent-parent","relationshipToParent":"subagent","rootThreadId":"subagent-parent"},"forkedFrom":{"type":"node","nodeId":"node-1"}}';
      const watchedPayload = JSON.stringify({
        pullRequests: [
          {
            host: "github.com",
            repository: "owner/repo",
            number: 7,
            url: "https://github.com/owner/repo/pull/7",
            source: "agent",
            linkedAt: "2026-08-01T00:00:00.000Z",
            snapshot: null,
            stack: null,
            watch: {
              startedAt: "2026-08-01T00:00:00.000Z",
              headSha: null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-08-01T00:00:00.000Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
            },
          },
        ],
      });
      const threads = [
        ["stopped-thread", "project-kept", "completed", watchedPayload, "2026-08-01"],
        ["fork-thread", "project-kept", "completed", forkPayload, "2026-08-02"],
        ["running-thread", "project-kept", "running", "{}", "2026-08-05"],
        ["settled-thread", "project-kept", "completed", '{"settledAt":"2026-08-01"}', "2026-08-05"],
        [
          "archived-thread",
          "project-kept",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-05",
        ],
        [
          "limit-thread",
          "project-kept",
          "completed",
          '{"limitRecovery":{"autoResume":true}}',
          "2026-08-05",
        ],
        ["subagent-parent", "project-kept", "completed", "{}", "2026-08-05"],
        ["subagent-child", "project-kept", "completed", subagentPayload, "2026-08-05"],
        ["deleted-project-thread", "project-deleted", "completed", "{}", "2026-08-05"],
        // Finished, but startup recovery would deliver its unread steer and start a turn.
        ["steer-thread", "project-kept", "completed", "{}", "2026-08-09"],
      ] as const;
      for (const [threadId, projectId, runStatus, payload, updatedAt] of threads) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${threadId}, ${projectId}, ${threadId}, 'codex', 'full-access', 'default', '2026-08-01', ${updatedAt}, ${payload})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${`run-${threadId}`}, ${threadId}, 1, 'codex', ${runStatus}, '2026-08-01', '{}')`;
        yield* sql`INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${`event-${threadId}`}, 'thread', ${threadId}, 0, 'thread.created', '2026-08-01', 'user', '{}', '{}', 2)`;
      }
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('steer-item', 'steer-thread', 'run-steer-thread', 2, 'user_message', 'pending',
          '2026-08-09', '{"inputIntent":"steer"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
        (provider_session_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('session-shared', 'running-thread', 'codex', 'stopped', '2026-08-01', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
        (provider_session_id, thread_id)
        VALUES ('session-shared', 'running-thread'), ('session-shared', 'stopped-thread')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
        VALUES ('transfer-1', 'archived-thread', 'stopped-thread', 'provider_handoff', 'completed', '2026-08-01', '{}')`;
    }),
  );
  return databasePath;
});

it.layer(NodeServices.layer)("migrate-dev-db", (it) => {
  it.effect("keeps stopped and settled thread families and clears pending work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );

      assert.equal(result.databasePath, path.join(destDir, "userdata", "statev2.sqlite"));
      const kept = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`;
          const events = yield* sql<{ stream_id: string }>`
            SELECT stream_id FROM orchestration_events ORDER BY stream_id`;
          const sessions = yield* sql<{ provider_session_id: string }>`
            SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions`;
          const [pullRequest] = yield* sql<{ url: string | null; watch: string | null }>`
            SELECT
              json_extract(payload_json, '$.pullRequests[0].url') AS url,
              json_extract(payload_json, '$.pullRequests[0].watch') AS watch
            FROM orchestration_v2_projection_threads WHERE thread_id = 'stopped-thread'`;
          const [project] = yield* sql<{ scripts_json: string }>`
            SELECT scripts_json FROM projection_projects WHERE project_id = 'project-kept'`;
          const [leftovers] = yield* sql<{
            transfers: number;
          }>`
            SELECT
              (SELECT COUNT(*) FROM orchestration_v2_projection_context_transfers) AS transfers`;
          return { threads, events, sessions, pullRequest, project, leftovers };
        }),
      );
      assert.deepStrictEqual(
        kept.threads.map((row) => row.thread_id),
        ["fork-thread", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.events.map((row) => row.stream_id),
        ["fork-thread", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.sessions.map((row) => row.provider_session_id),
        ["session-shared"],
      );
      assert.deepStrictEqual(
        kept.pullRequest,
        { url: "https://github.com/owner/repo/pull/7", watch: null },
        "copied pull request links keep their history but stop being watched",
      );
      assert.deepStrictEqual(
        JSON.parse(kept.project?.scripts_json ?? "[]"),
        [
          {
            id: "lint",
            name: "Lint",
            command: "vp lint",
            icon: "lint",
            runOnWorktreeCreate: false,
          },
          {
            id: "teardown",
            name: "Teardown",
            command: "./teardown",
            icon: "configure",
            runOnWorktreeCreate: false,
          },
        ],
        "copied project scripts stay listed but never run on settle in the original checkout",
      );
      assert.deepStrictEqual(kept.leftovers, {
        transfers: 0,
      });
    }),
  );

  it.effect("drops resumable families from a seed in place, the pending steer included", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-resumable-" });
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-home-" });
      const database = yield* createFixtureSource(dir);

      assert.equal(yield* dropResumableFamilies(database, { sharedHome }), 4);
      const { threads, sessions } = yield* withDatabase(
        database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return {
            threads: yield* sql<{ thread_id: string }>`
              SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`,
            sessions: yield* sql<{ provider_session_id: string }>`
              SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions`,
          };
        }),
      );
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        [
          "archived-thread",
          "deleted-project-thread",
          "fork-thread",
          "settled-thread",
          "stopped-thread",
        ],
      );
      assert.deepStrictEqual(
        sessions.map((row) => row.provider_session_id),
        ["session-shared"],
        "a session the kept stopped-thread still binds stays with it",
      );
      assert.equal(yield* dropResumableFamilies(database, { sharedHome }), 0);
    }),
  );

  it.effect("refuses to drop from the shared database through a symlink or a hard link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-link-" });
      const fixture = yield* createFixtureSource(sharedHome);
      const live = path.join(sharedHome, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(live), { recursive: true });
      yield* fs.rename(fixture, live);
      const symlink = path.join(elsewhere, "statev2.sqlite");
      yield* fs.symlink(live, symlink);
      // A hard link has its own path; only the file's identity gives it away.
      const hardLink = path.join(elsewhere, "copy.sqlite");
      yield* fs.link(live, hardLink);

      for (const link of [symlink, hardLink]) {
        const refused = yield* Effect.flip(dropResumableFamilies(link, { sharedHome }));
        assert.equal(refused._tag, "MigrateDevDbSharedHomeError", link);
      }
      yield* fs.remove(hardLink);
      const copy = yield* createFixtureSource(elsewhere);
      for (const name of [
        "statev2.sqlite-wal",
        "statev2.sqlite-shm",
        "statev2.sqlite-journal",
        "server-owner.sqlite",
        "server-owner.sqlite-wal",
        "server-owner.sqlite-shm",
        "server-owner.sqlite-journal",
      ]) {
        const alias = path.join(path.dirname(copy), name);
        yield* fs.link(live, alias);
        const refused = yield* Effect.flip(dropResumableFamilies(copy, { sharedHome }));
        assert.equal(refused._tag, "MigrateDevDbSharedHomeError", name);
        yield* fs.remove(alias);
      }
      const threads = yield* withDatabase(
        live,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads`;
          return Number(row?.n ?? 0);
        }),
      );
      assert.equal(threads, 10, "the shared database is untouched");
    }),
  );

  it.effect("protects the OS account's database when HOME is overridden", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const accountHome = path.join(root, "account");
      const override = path.join(root, "override");
      const sharedHome = path.join(accountHome, ".local", "share", "hobotnica");
      const source = yield* createFixtureSource(override);
      const database = yield* createFixtureSource(sharedHome);
      const before = yield* fs.readFile(database);
      yield* Effect.acquireRelease(
        Effect.sync(() => (account.home = accountHome)),
        () => Effect.sync(() => (account.home = undefined)),
      );
      const migrate = runMigrateDevDb({
        baseDir: sharedHome,
        source,
        projects: 5,
        threadsPerProject: 10,
      });
      const errors = yield* Effect.all([
        Effect.flip(migrate),
        Effect.flip(dropResumableFamilies(database)),
      ]).pipe(Effect.provideService(HostProcess.HomeDirectory, override));
      assert.deepStrictEqual(
        errors.map((error) => error._tag),
        ["MigrateDevDbSharedHomeError", "MigrateDevDbSharedHomeError"],
      );
      account.home = null;
      const unavailable = yield* Effect.all([
        Effect.flip(migrate),
        Effect.flip(dropResumableFamilies(database)),
      ]).pipe(Effect.provideService(HostProcess.HomeDirectory, override));
      assert.deepStrictEqual(
        unavailable.map((error) => error._tag),
        ["MigrateDevDbAccountHomeUnavailableError", "MigrateDevDbAccountHomeUnavailableError"],
      );
      assert.deepStrictEqual(yield* fs.readFile(database), before);
      assert.deepStrictEqual(yield* fs.readDirectory(path.dirname(database)), ["statev2.sqlite"]);
    }),
  );

  it.effect("never copies an archived thread, and new events append after the source's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-slice-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-slice-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const [sourceSequence] = yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ seq: number }>`
            SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'`;
        }),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 100 },
        { sharedHome: sourceDir },
      );

      const copied = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [archivedRows] = yield* sql<{ count: number }>`
            SELECT
              (SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE thread_id = 'archived-thread')
              + (SELECT COUNT(*) FROM orchestration_events WHERE stream_id = 'archived-thread')
              AS count`;
          const [sequence] = yield* sql<{ seq: number }>`
            SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'`;
          return { archivedRows: archivedRows?.count, sequence: sequence?.seq };
        }),
      );
      assert.equal(copied.archivedRows, 0);
      assert.equal(copied.sequence, sourceSequence?.seq);
    }),
  );

  it.effect("skips a thread family larger than the per-project limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-family-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-family-dest-" });
      const source = yield* createFixtureSource(sourceDir);

      // stopped-thread and its fork are 2 threads; settled-thread is 1.
      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 1 },
        { sharedHome: sourceDir },
      );
      const threads = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads`;
        }),
      );
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        ["settled-thread"],
      );
    }),
  );

  it.effect("upgrades an empty source to the golden initial schema", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-empty-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-empty-dest-" });
      const stateDir = path.join(sourceDir, "userdata");
      const source = path.join(stateDir, "statev2.sqlite");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* withDatabase(source, runMigrations({ toMigrationInclusive: 0 }));

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      );
      assert.include(result.executedMigrations, "1_HobotnicaInitial");
    }),
  );

  it.effect("refuses while a dev server holds the destination", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-busy-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-busy-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(destDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "server-runtime.json"),
        `{"version":1,"pid":${process.pid}}`,
      );

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbServerRunningError");
      if (error._tag === "MigrateDevDbServerRunningError") {
        assert.equal(error.pid, process.pid);
      }
    }),
  );

  it.effect("preserves committed WAL rows when replacing the destination fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(baseDir, "userdata");
      const database = path.join(stateDir, "statev2.sqlite");
      yield* fs.makeDirectory(stateDir);
      yield* withDatabase(
        path.join(sourceDir, "wal-fixture.sqlite"),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE original (value TEXT)`;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* fs.copyFile(path.join(sourceDir, "wal-fixture.sqlite"), database);
          yield* sql`INSERT INTO original VALUES ('committed in WAL')`;
          yield* fs.copyFile(path.join(sourceDir, "wal-fixture.sqlite-wal"), `${database}-wal`);
        }),
      );
      const original = yield* fs.stat(database);
      const platform = yield* HostProcess.Platform;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const node = yield* HostProcess.ExecutablePath;
      const writeDuringRename = spawner
        .exitCode(
          ChildProcess.make(node, [
            "--input-type=module",
            "-e",
            `import { DatabaseSync } from "node:sqlite";
         const db = new DatabaseSync(process.argv[1]);
         try {
           db.exec("PRAGMA busy_timeout = 0; INSERT INTO original VALUES ('racing writer')");
           process.exitCode = 2;
         } catch (error) {
           if (error.errcode !== 5) throw error;
         } finally {
           db.close();
         }`,
            database,
          ]),
        )
        .pipe(
          Effect.orDie,
          Effect.map((code) => assert.equal(code, 0)),
        );
      const failingRename = FileSystem.make({
        ...fs,
        rename: (from, to) =>
          to === database
            ? (platform === "win32" ? Effect.void : writeDuringRename).pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: from,
                    }),
                  ),
                ),
              )
            : fs.rename(from, to),
      });
      const error = yield* runMigrateDevDb(
        { baseDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.provideService(FileSystem.FileSystem, failingRename), Effect.flip);
      assert.equal(error._tag, "MigrateDevDbPhaseError");
      if (error._tag === "MigrateDevDbPhaseError") assert.equal(error.phase, "compact");
      assert.deepStrictEqual((yield* fs.stat(database)).ino, original.ino);
      const rows = yield* withDatabase(
        database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(yield* sql`PRAGMA journal_mode`, [{ journal_mode: "wal" }]);
          return yield* sql<{ value: string }>`SELECT value FROM original`;
        }),
      );
      assert.deepStrictEqual(rows, [{ value: "committed in WAL" }]);
      assert.deepStrictEqual((yield* fs.readDirectory(stateDir)).sort(), [
        "server-owner.sqlite",
        "statev2.sqlite",
      ]);
    }),
  );

  it.effect.each(["linux", "win32"] as const)(
    "publishes even when directory fsync is unavailable (%s)",
    (platform) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDir = yield* fs.makeTempDirectoryScoped();
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const source = yield* createFixtureSource(sourceDir);
        const stateDir = path.join(yield* fs.realPath(baseDir), "userdata");
        let attempts = 0;
        const noDirectorySync = FileSystem.make({
          ...fs,
          open: (file, options) =>
            file !== stateDir
              ? fs.open(file, options)
              : Effect.gen(function* () {
                  attempts += 1;
                  return yield* PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "open",
                    pathOrDescriptor: file,
                  });
                }),
        });
        const result = yield* runMigrateDevDb(
          { baseDir, source, projects: 5, threadsPerProject: 10 },
          { sharedHome: sourceDir },
        ).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(FileSystem.FileSystem, noDirectorySync),
        );
        assert.isTrue(yield* fs.exists(result.databasePath));
        assert.equal(attempts, platform === "win32" ? 0 : 2);
      }),
  );

  it.effect("refuses an overlapping migration while the first owns its staging files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(baseDir, "userdata");
      const legacySnapshot = "statev2.sqlite.migrate-dev-db-tmp";
      yield* fs.makeDirectory(stateDir);
      yield* fs.writeFileString(path.join(stateDir, legacySnapshot), "left by an earlier run");
      const orphans = ["snapshot", "compacted"].flatMap((kind) =>
        ["", "-wal", "-shm", "-journal"].map(
          (suffix) =>
            `statev2.sqlite.migrate-9b99ee64-3054-452a-ac6c-a574ee714a92.${kind}${suffix}`,
        ),
      );
      for (const orphan of orphans) yield* fs.writeFileString(path.join(stateDir, orphan), "");
      const ready = yield* Deferred.make<void>();
      const replace = yield* Deferred.make<void>();
      const pausedRename = FileSystem.make({
        ...fs,
        rename: (from, to) =>
          Deferred.succeed(ready, undefined).pipe(
            Effect.andThen(Deferred.await(replace).pipe(Effect.interruptible)),
            Effect.andThen(fs.rename(from, to)),
          ),
      });
      const migrate = runMigrateDevDb(
        { baseDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      );
      const first = yield* migrate.pipe(
        Effect.provideService(FileSystem.FileSystem, pausedRename),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(first).pipe(Effect.asVoid));
      const staging = (yield* fs.readDirectory(stateDir)).sort();
      for (const orphan of orphans) assert.notInclude(staging, orphan);
      const stagedDatabases = staging.filter((name) => /\.(compacted|snapshot)$/.test(name));
      assert.lengthOf(stagedDatabases, 2);
      for (const name of stagedDatabases) {
        assert.match(name, /^statev2\.sqlite\.migrate-[0-9a-f-]{36}\.(compacted|snapshot)$/);
        assert.equal((yield* fs.stat(path.join(stateDir, name))).mode & 0o777, 0o600);
      }
      const error = yield* Effect.flip(migrate);
      assert.equal(error._tag, "ServerAlreadyRunningError");
      assert.deepStrictEqual((yield* fs.readDirectory(stateDir)).sort(), staging);
      yield* Deferred.succeed(replace, undefined);
      const { databasePath } = yield* Fiber.join(first);
      const { integrity, mode } = yield* withDatabase(
        databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return {
            integrity: yield* sql`PRAGMA integrity_check`,
            mode: yield* sql`PRAGMA journal_mode`,
          };
        }),
      );
      assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
      assert.deepStrictEqual(mode, [{ journal_mode: "wal" }]);
      assert.deepStrictEqual((yield* fs.readDirectory(stateDir)).sort(), [
        "server-owner.sqlite",
        "statev2.sqlite",
        legacySnapshot,
      ]);
      assert.equal(
        yield* fs.readFileString(path.join(stateDir, legacySnapshot)),
        "left by an earlier run",
      );
    }),
  );

  it.effect("preserves the destination when the ownership lock or a WAL reader is active", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const database = yield* createFixtureSource(baseDir);
      const migrate = runMigrateDevDb(
        { baseDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      );
      const original = yield* fs.readFile(database);
      const owned = yield* holdServerOwnershipLock(
        path.join(path.dirname(database), "server-runtime.json"),
      ).pipe(
        Effect.andThen(
          Effect.all([
            Effect.flip(migrate),
            Effect.flip(dropResumableFamilies(database, { sharedHome: sourceDir })),
          ]),
        ),
        Effect.scoped,
      );
      assert.deepStrictEqual(
        owned.map((error) => error._tag),
        ["ServerAlreadyRunningError", "ServerAlreadyRunningError"],
      );
      assert.deepStrictEqual(yield* fs.readFile(database), original);

      yield* withDatabase(
        database,
        Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          yield* writer`PRAGMA journal_mode = WAL`;
          yield* writer`CREATE TABLE original (value TEXT)`;
          yield* withDatabase(
            database,
            Effect.gen(function* () {
              const reader = yield* SqlClient.SqlClient;
              yield* reader`BEGIN`;
              yield* reader`SELECT * FROM original`;
              yield* writer`INSERT INTO original VALUES ('held in WAL')`;
              const [main, wal] = yield* Effect.all([
                fs.readFile(database),
                fs.readFile(`${database}-wal`),
              ]);
              const busy = yield* Effect.flip(migrate);
              assert.equal(busy._tag, "MigrateDevDbDestinationBusyError");
              if (busy._tag === "MigrateDevDbDestinationBusyError")
                assert.equal(busy.reason, "wal-held");
              assert.deepStrictEqual(yield* fs.readFile(database), main);
              assert.deepStrictEqual(yield* fs.readFile(`${database}-wal`), wal);
              assert.deepStrictEqual(yield* writer`SELECT value FROM original`, [
                { value: "held in WAL" },
              ]);
            }),
          );
        }),
      );
    }),
  );

  it.effect("refuses a source that resolves to a destination path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-overlap-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-overlap-dest-" });
      const destination = path.join(destDir, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      yield* fs.writeFileString(destination, "original database bytes");

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source: destination, projects: 5, threadsPerProject: 10 },
        { sharedHome: sharedDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbSourceIsDestinationError");
      assert.equal(yield* fs.readFileString(destination), "original database bytes");
    }),
  );

  it.effect("refuses to rebuild the shared home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
      const source = yield* createFixtureSource(sourceDir);

      const error = yield* runMigrateDevDb(
        { baseDir: sourceDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbSharedHomeError");
    }),
  );

  it.effect(
    "refuses a shared userdata symlink or hardlinked SQLite file before acquiring ownership",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
        const source = yield* createFixtureSource(path.join(baseDir, "source"));
        const sharedDatabase = yield* createFixtureSource(sharedHome);
        const sharedStateDir = path.dirname(sharedDatabase);
        const stateDir = path.join(baseDir, "userdata");
        const migrate = runMigrateDevDb(
          { baseDir, source, projects: 5, threadsPerProject: 10 },
          { sharedHome },
        );
        const bytes = yield* fs.readFile(sharedDatabase);
        yield* fs.symlink(sharedStateDir, stateDir);
        assert.equal((yield* Effect.flip(migrate))._tag, "MigrateDevDbSharedHomeError");
        assert.deepStrictEqual(yield* fs.readDirectory(sharedStateDir), ["statev2.sqlite"]);
        assert.deepStrictEqual(yield* fs.readFile(sharedDatabase), bytes);

        yield* fs.remove(stateDir);
        yield* fs.makeDirectory(stateDir);
        for (const name of [
          "server-owner.sqlite",
          "server-owner.sqlite-journal",
          "statev2.sqlite",
          "statev2.sqlite-wal",
          "statev2.sqlite-shm",
          "statev2.sqlite-journal",
        ]) {
          const link = path.join(stateDir, name);
          yield* fs.link(sharedDatabase, link);
          assert.equal((yield* Effect.flip(migrate))._tag, "MigrateDevDbSharedHomeError", name);
          assert.deepStrictEqual(yield* fs.readDirectory(stateDir), [name]);
          assert.deepStrictEqual(yield* fs.readFile(sharedDatabase), bytes);
          yield* fs.remove(link);
        }
      }),
  );

  it.effect("requires an explicit source and rejects any stock ~/.t3 path before I/O", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-stock-" });
      const fakeHome = path.join(root, "home");
      const stockT3 = path.join(fakeHome, ".t3");
      const safeSourceDir = path.join(root, "safe-source");
      const safeDestDir = path.join(root, "safe-dest");
      yield* fs.makeDirectory(fakeHome, { recursive: true });
      const safeSource = yield* createFixtureSource(safeSourceDir);

      const missingSource = yield* runMigrateDevDb({
        baseDir: safeDestDir,
        source: "   ",
        projects: 5,
        threadsPerProject: 10,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
      assert.equal(missingSource._tag, "MigrateDevDbSourceRequiredError");

      const stockSourceErr = yield* runMigrateDevDb({
        baseDir: safeDestDir,
        source: path.join(stockT3, "userdata", "statev2.sqlite"),
        projects: 5,
        threadsPerProject: 10,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
      assert.equal(stockSourceErr._tag, "StockT3HomeForbiddenError");

      const stockDestErr = yield* runMigrateDevDb({
        baseDir: path.join(stockT3, "nested-dev"),
        source: safeSource,
        projects: 5,
        threadsPerProject: 10,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
      assert.equal(stockDestErr._tag, "StockT3HomeForbiddenError");
      assert.isFalse(yield* fs.exists(stockT3));

      const danglingLink = path.join(root, "dangling-to-stock");
      yield* fs.symlink(path.join(stockT3, "sub"), danglingLink);
      const stockLinkErr = yield* runMigrateDevDb({
        baseDir: danglingLink,
        source: safeSource,
        projects: 5,
        threadsPerProject: 10,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
      assert.equal(stockLinkErr._tag, "StockT3HomeForbiddenError");
      assert.isFalse(yield* fs.exists(stockT3));

      const dropErr = yield* dropResumableFamilies(
        path.join(stockT3, "userdata", "statev2.sqlite"),
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
      assert.equal(dropErr._tag, "StockT3HomeForbiddenError");
      assert.isFalse(yield* fs.exists(stockT3));

      const stockDatabase = path.join(stockT3, "userdata", "statev2.sqlite");
      const destStateDir = path.join(safeDestDir, "userdata");
      const lockJournal = path.join(destStateDir, "server-owner.sqlite-journal");
      yield* fs.makeDirectory(path.dirname(stockDatabase), { recursive: true });
      yield* fs.makeDirectory(destStateDir, { recursive: true });
      yield* fs.writeFileString(stockDatabase, "protected stock fixture");
      yield* fs.link(stockDatabase, lockJournal);
      const stockHardlink = yield* runMigrateDevDb({
        baseDir: safeDestDir,
        source: safeSource,
        projects: 5,
        threadsPerProject: 10,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
      assert.equal(stockHardlink._tag, "StockT3HomeForbiddenError");
      const dropHardlink = yield* dropResumableFamilies(
        path.join(destStateDir, "statev2.sqlite"),
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
      assert.equal(dropHardlink._tag, "StockT3HomeForbiddenError");
      assert.deepStrictEqual(yield* fs.readDirectory(destStateDir), [
        "server-owner.sqlite-journal",
      ]);
      assert.equal(yield* fs.readFileString(stockDatabase), "protected stock fixture");
    }),
  );
});
