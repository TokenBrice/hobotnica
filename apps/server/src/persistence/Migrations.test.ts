import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Ref from "effect/Ref";
import { ThreadId, type DatabaseMigrationProgress as Progress } from "@hobotnica/contracts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { migrationManifest, runMigrations } from "./Migrations.ts";

const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("applies the golden initial schema, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const current = yield* Ref.make<Progress | null>(null);

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 0 }), []);

      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        migrationManifest,
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      const queries: Array<string> = [];
      const recordQuery: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        queries.push(query);
        return Effect.succeed(statement);
      };
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provideService(Statement.CurrentTransformer, recordQuery),
        ),
        [],
      );
      // Up-to-date DB reads sqlite_master once and effect_sql_migrations once (6 -> 2).
      assert.strictEqual(queries.length, 2);
      assert.isNull(yield* Ref.get(current));

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades migration 011 without backfilling existing delegated tasks", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 11 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id,
          origin, status, updated_at, payload_json
        ) VALUES ('task', 'parent', 'run', 'node', 'codex', 'child', 'app_owned',
          'running', '2026-01-01', '{}')
      `;
      assert.deepEqual(yield* runMigrations(), migrationManifest.slice(11));
      assert.deepEqual(yield* sql`SELECT subagent_id FROM orchestration_v2_projection_subagents`, [
        { subagent_id: "task" },
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_v2_projection_wake_groups`, []);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_v2_projection_task_timeouts`, []);
      assert.deepEqual(
        yield* sql`SELECT * FROM orchestration_v2_projection_task_timeout_blockers`,
        [],
      );
      yield* sql`PRAGMA query_only = ON`;
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades seeded migration 010 rows without indexing them at startup", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 10 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('historic', 'thread', 1, 'file_change', 'completed', '2026-01-01',
          '{"type":"file_change","status":"completed","fileName":"historic.txt"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('historic', 'thread', 'user', 0, '2026-01-01', '2026-01-01', '{"text":"legacy"}')
      `;
      assert.deepEqual(yield* runMigrations(), migrationManifest.slice(10));
      assert.deepEqual(
        yield* sql`
        SELECT cursor_rowid, high_water_rowid, needs_reset
        FROM orchestration_v2_extended_search_backfill ORDER BY source
      `,
        [
          { cursor_rowid: 0, high_water_rowid: null, needs_reset: 0 },
          { cursor_rowid: 0, high_water_rowid: null, needs_reset: 0 },
        ],
      );
      assert.deepEqual(
        yield* sql`
        SELECT extended_search_text FROM orchestration_v2_projection_turn_items
      `,
        [{ extended_search_text: null }],
      );
      assert.deepEqual(
        yield* sql`
        SELECT subagent_search_text FROM orchestration_v2_projection_messages
      `,
        [{ subagent_search_text: null }],
      );
      assert.deepEqual(
        yield* sql`
        SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'legacy'
      `,
        [{ rowid: 1 }],
      );
      yield* sql`PRAGMA query_only = ON`;
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a migration 007 database with a nullable rollback timestamp", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 7 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, completed_at, payload_json)
        VALUES ('historical', 'thread', 1, 'codex', 'codex', 'completed', '2026-01-01', '2026-01-02', '{}'),
          ('rewound', 'thread', 2, 'codex', 'codex', 'rolled_back', '2026-01-01', '2026-01-03T00:00:00.000Z', '{}')
      `;
      assert.deepEqual(
        yield* runMigrations({ toMigrationInclusive: 15 }),
        migrationManifest.slice(7, 15),
      );
      assert.deepEqual(
        yield* sql`
        SELECT rolled_back_at, json_extract(payload_json, '$.rolledBackAt') AS payload
        FROM orchestration_v2_projection_runs ORDER BY ordinal
      `,
        [
          { rolled_back_at: null, payload: null },
          { rolled_back_at: "2026-01-03T00:00:00.000Z", payload: "2026-01-03T00:00:00.000Z" },
        ],
      );
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_v2_turn_checkpoints`, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "unblocks turns held by turn checkpoint captures and rewinds recorded before the upgrade",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 14 });
        const thread = (threadId: string) => sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json)
          VALUES (${threadId}, 'project', 'Thread', 'codex', 'full-access', 'default',
            '2026-01-01', '2026-01-01', ${JSON.stringify({
              checkpointOperation:
                threadId === "rewind-thread"
                  ? { requestId: "rewind", kind: "rewind", phase: "repair_required", targetId: "x" }
                  : null,
            })})
        `;
        const run = (
          runId: string,
          threadId: string,
          ordinal: number,
          status: string,
          payload = {},
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at,
                payload_json)
            VALUES (${runId}, ${threadId}, ${ordinal}, 'codex', 'codex', ${status}, '2026-01-01',
              ${JSON.stringify(payload)})
          `;
        const effect = (
          effectId: string,
          threadId: string,
          request: { readonly type: string; readonly [key: string]: string },
        ) =>
          sql`
            INSERT INTO orchestration_v2_effect_outbox
              (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
                available_at, created_at, updated_at)
            VALUES (${effectId}, ${`command:${effectId}`}, ${threadId}, ${request.type},
              ${JSON.stringify(request)}, 'pending', 0, '2026-01-01T00:00:00.000Z',
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
          `;
        const pending = { checkpoint: { state: "pending" } };

        // A server stopped while capturing a finished turn's changes.
        yield* thread("capture-thread");
        yield* run("captured", "capture-thread", 1, "completed", pending);
        yield* run("capture-queued", "capture-thread", 2, "queued");
        yield* sql`
          INSERT INTO orchestration_v2_turn_checkpoints
            (thread_id, run_id, scope_id, checkpoint_id, state, manifest_json, capture_session)
          VALUES ('capture-thread', 'captured', 'scope', 'checkpoint', 'after_capturing', '{}',
            'previous-server')
        `;
        yield* effect("capture-start", "capture-thread", {
          type: "provider-turn.start",
          runId: "capture-next",
        });
        // A rewind that needed repair, with its retired apply effect still queued.
        yield* thread("rewind-thread");
        yield* run("rewound", "rewind-thread", 1, "completed");
        yield* run("rewind-queued", "rewind-thread", 2, "queued");
        yield* sql`
          INSERT INTO orchestration_v2_checkpoint_operations
            (request_id, thread_id, kind, phase, journal_json)
          VALUES ('rewind', 'rewind-thread', 'rewind', 'repair_required', '{}')
        `;
        yield* effect("rewind-apply", "rewind-thread", {
          type: "checkpoint.apply",
          requestId: "rewind",
        });
        yield* effect("rewind-start", "rewind-thread", {
          type: "provider-turn.start",
          runId: "rewind-next",
        });
        // A finalizer still pending rechecks the queue itself once it settles.
        yield* thread("finalizing-thread");
        yield* run("finalizing", "finalizing-thread", 1, "completed", pending);
        yield* effect("effect:run.finalize:finalizing", "finalizing-thread", {
          type: "run.finalize",
          runId: "finalizing",
          scopeId: "scope",
        });

        assert.deepEqual(
          yield* runMigrations({ toMigrationInclusive: 15 }),
          migrationManifest.slice(14, 15),
        );

        assert.deepEqual(yield* sql`SELECT phase FROM orchestration_v2_checkpoint_operations`, [
          { phase: "failed" },
        ]);
        assert.deepEqual(yield* sql`SELECT state FROM orchestration_v2_turn_checkpoints`, [
          { state: "unavailable" },
        ]);
        assert.deepEqual(
          yield* sql`
            SELECT run_id, json_extract(payload_json, '$.checkpoint.state') AS state
            FROM orchestration_v2_projection_runs
            WHERE json_type(payload_json, '$.checkpoint') IS NOT NULL ORDER BY run_id
          `,
          [
            { run_id: "captured", state: "unavailable" },
            { run_id: "finalizing", state: "unavailable" },
          ],
        );
        assert.deepEqual(
          yield* sql`
            SELECT json_extract(payload_json, '$.checkpointOperation.phase') AS phase
            FROM orchestration_v2_projection_threads WHERE thread_id = 'rewind-thread'
          `,
          [{ phase: "failed" }],
        );
        assert.deepEqual(
          yield* sql`
            SELECT effect_id, thread_id, effect_type, status, payload_json
            FROM orchestration_v2_effect_outbox
            WHERE effect_type IN ('run.finalize.recheck', 'checkpoint.apply')
            ORDER BY effect_id
          `,
          [
            {
              effect_id: "effect:run.finalize.recheck:captured:upgrade-015",
              thread_id: "capture-thread",
              effect_type: "run.finalize.recheck",
              status: "pending",
              payload_json: '{"type":"run.finalize.recheck","runId":"captured"}',
            },
            {
              effect_id: "effect:run.finalize.recheck:rewound:upgrade-015",
              thread_id: "rewind-thread",
              effect_type: "run.finalize.recheck",
              status: "pending",
              payload_json: '{"type":"run.finalize.recheck","runId":"rewound"}',
            },
            {
              effect_id: "rewind-apply",
              thread_id: "rewind-thread",
              effect_type: "checkpoint.apply",
              status: "cancelled",
              payload_json: '{"type":"checkpoint.apply","requestId":"rewind"}',
            },
          ],
        );

        // The migration stamps its rows with the wall clock.
        yield* TestClock.setTime(Date.UTC(2200, 0, 1));
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        for (const threadId of ["capture-thread", "rewind-thread"]) {
          assert.isTrue(
            yield* projections.canStartQueuedRun(ThreadId.make(threadId)),
            `${threadId} can start its queued run`,
          );
        }
        const claimed: Array<string> = [];
        for (;;) {
          const next = yield* outbox.claimNext({ workerId: "upgrade" });
          if (Option.isNone(next)) break;
          claimed.push(next.value.id);
          yield* outbox.succeed({ effectId: next.value.id, workerId: "upgrade" });
        }
        assert.sameMembers(claimed, [
          "effect:run.finalize.recheck:captured:upgrade-015",
          "effect:run.finalize.recheck:rewound:upgrade-015",
          "effect:run.finalize:finalizing",
          "effect:run.finalize.recheck:finalizing",
          "capture-start",
          "rewind-start",
        ]);
        // Each thread's queue recheck runs before the turn start held behind it.
        assert.isBelow(
          claimed.indexOf("effect:run.finalize.recheck:captured:upgrade-015"),
          claimed.indexOf("capture-start"),
        );
        assert.isBelow(
          claimed.indexOf("effect:run.finalize.recheck:rewound:upgrade-015"),
          claimed.indexOf("rewind-start"),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(ProjectionStore.layer, EffectOutbox.layer).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );

  it.effect("resets a provider session that an interrupted rewind may have truncated", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 14 });
      const nativeRef = { driver: "codex", nativeId: "native-session", strength: "strong" };
      const thread = (threadId: string, providerThreadId: string) => sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, payload_json)
        VALUES (${threadId}, 'project', 'Thread', 'codex', 'full-access', 'default',
          ${providerThreadId}, '2026-01-01', '2026-01-01', '{}')
      `;
      const providerThread = (providerThreadId: string, threadId: string) => sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, provider_session_id, status, updated_at,
            payload_json)
        VALUES (${providerThreadId}, ${threadId}, 'codex', 'provider-session', 'idle',
          '2026-01-01', ${JSON.stringify({
            id: providerThreadId,
            providerSessionId: "provider-session",
            nativeThreadRef: nativeRef,
          })})
      `;
      const operation = (requestId: string, threadId: string, kind: string, phase: string) => sql`
        INSERT INTO orchestration_v2_checkpoint_operations
          (request_id, thread_id, kind, phase, journal_json)
        VALUES (${requestId}, ${threadId}, ${kind}, ${phase},
          ${JSON.stringify({ request: { type: kind }, repairFrom: "prepared" })})
      `;
      // v0.2.8 stopped after the provider truncated its conversation, before files were restored.
      yield* thread("applied-thread", "applied-provider");
      yield* providerThread("applied-provider", "applied-thread");
      yield* operation("applied", "applied-thread", "rewind", "provider_applied");
      // Neither a rewind stopped before the provider call nor a fork touched provider history.
      yield* thread("prepared-thread", "prepared-provider");
      yield* providerThread("prepared-provider", "prepared-thread");
      yield* operation("prepared", "prepared-thread", "rewind", "repair_required");
      yield* thread("fork-thread", "fork-provider");
      yield* providerThread("fork-provider", "fork-thread");
      yield* operation("fork", "fork-thread", "fork", "restoring");

      assert.deepEqual(
        yield* runMigrations({ toMigrationInclusive: 15 }),
        migrationManifest.slice(14, 15),
      );

      assert.deepEqual(
        yield* sql`
          SELECT provider_thread_id, provider_session_id,
            json_extract(payload_json, '$.nativeThreadRef') AS native_ref,
            json_extract(payload_json, '$.providerSessionId') AS session
          FROM orchestration_v2_projection_provider_threads ORDER BY provider_thread_id
        `,
        [
          {
            provider_thread_id: "applied-provider",
            provider_session_id: "provider-session",
            native_ref: null,
            session: "provider-session",
          },
          {
            provider_thread_id: "fork-provider",
            provider_session_id: "provider-session",
            native_ref: JSON.stringify(nativeRef),
            session: "provider-session",
          },
          {
            provider_thread_id: "prepared-provider",
            provider_session_id: "provider-session",
            native_ref: JSON.stringify(nativeRef),
            session: "provider-session",
          },
        ],
      );
      const operations = yield* sql<{
        readonly request_id: string;
        readonly phase: string;
        readonly error: string;
      }>`
        SELECT request_id, phase, json_extract(journal_json, '$.retiredError') AS error
        FROM orchestration_v2_checkpoint_operations ORDER BY request_id
      `;
      assert.deepEqual(
        operations.map(({ request_id, phase }) => [request_id, phase]),
        [
          ["applied", "failed"],
          ["fork", "failed"],
          ["prepared", "failed"],
        ],
      );
      assert.match(operations[0]!.error, /provider session was reset/u);
      assert.notMatch(operations[1]!.error, /provider session was reset/u);
      assert.notMatch(operations[2]!.error, /provider session was reset/u);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("removes retired storage from a seeded migration 015 database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* runMigrations({ toMigrationInclusive: 15 });

      const thread =
        '{"activeProviderThreadId":"provider-thread","runtimeMode":"full-access","interactionMode":"default"}';
      const request = '{"resolvedAt":"2026-01-02T00:00:00.000Z"}';
      const scope = '{"advancesAppRunCount":false,"parentScopeId":"parent"}';
      const handoff = '{"toProviderThreadId":"provider-thread"}';
      const transfer =
        '{"sourceProviderInstanceId":"codex","targetProviderInstanceId":"claudeAgent"}';
      const node = '{"checkpointScopeId":"scope"}';

      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, payload_json)
        VALUES ('thread', 'project', 'Thread', 'codex', 'full-access', 'default',
          'provider-thread', '2026-01-01', '2026-01-02', ${thread})`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json)
        VALUES ('request', 'thread', 'node', 'approval', 'resolved', '2026-01-01', '2026-01-02', ${request})`;
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes
        (scope_id, thread_id, node_id, parent_scope_id, kind, ordinal_within_parent,
          advances_app_run_count, created_at, payload_json)
        VALUES ('scope', 'thread', 'node', 'parent', 'run', 1, 0, '2026-01-01', ${scope})`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_handoffs
        (context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy,
          status, updated_at, payload_json)
        VALUES ('handoff', 'thread', 'run', 'provider-thread', 'full_thread_summary',
          'ready', '2026-01-02', ${handoff})`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, type, status,
          source_provider, target_provider, source_provider_instance_id, target_provider_instance_id,
          updated_at, payload_json)
        VALUES ('transfer', 'source-thread', 'thread', 'fork', 'resolved_portable',
          'codex', 'claudeAgent', 'codex', 'claudeAgent', '2026-01-02', ${transfer})`;
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, root_node_id, kind, status, checkpoint_scope_id, payload_json)
        VALUES ('node', 'thread', 'node', 'provider_turn', 'completed', 'scope', ${node})`;

      yield* sql`INSERT INTO issue_tracker_accounts (tracker, account_id, created_at)
        VALUES ('github', 'account', '2026-01-01')`;
      yield* sql`INSERT INTO issue_tracker_bindings (project_id, tracker, scope, updated_at)
        VALUES ('project', 'github', 'owner/repo', '2026-01-01')`;
      yield* sql`INSERT INTO layout_command_approvals (project_id, kind, command_hash, approved_at)
        VALUES ('project', 'startup', 'hash', '2026-01-01')`;
      yield* sql`INSERT INTO provider_session_runtime
        (thread_id, provider_name, adapter_key, status, last_seen_at)
        VALUES ('thread', 'codex', 'codex', 'stopped', '2026-01-02')`;
      yield* sql`INSERT INTO orchestration_v2_turn_checkpoints
        (thread_id, run_id, scope_id, checkpoint_id, state, manifest_json, capture_session)
        VALUES ('thread', 'run', 'scope', 'checkpoint', 'failed', '{}', 'session')`;
      yield* sql`INSERT INTO orchestration_v2_checkpoint_operations
        (request_id, thread_id, kind, phase, journal_json)
        VALUES ('operation', 'thread', 'rollback', 'completed', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('item', 'thread', 1, 'command_execution', 'completed', '2026-01-02', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_verification_logs (thread_id, item_id, output, truncated)
        VALUES ('thread', 'item', 'output', 0)`;

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 16 }), [
        [16, "DropRetiredStorage"],
      ]);
      assert.deepEqual(
        yield* sql`SELECT name FROM sqlite_schema WHERE name IN (
          'issue_tracker_accounts', 'issue_tracker_bindings', 'layout_command_approvals',
          'provider_session_runtime', 'orchestration_v2_turn_checkpoints',
          'orchestration_v2_checkpoint_operations', 'orchestration_v2_verification_logs',
          'orchestration_v2_projection_checkpoint_scopes_parent_idx'
        )`,
        [],
      );

      for (const [suffix, payload, droppedColumns] of [
        [
          "threads",
          thread,
          ["default_provider", "runtime_mode", "interaction_mode", "active_provider_thread_id"],
        ],
        ["runtime_requests", request, ["resolved_at"]],
        ["checkpoint_scopes", scope, ["advances_app_run_count", "parent_scope_id"]],
        ["context_handoffs", handoff, ["to_provider_thread_id"]],
        [
          "context_transfers",
          transfer,
          [
            "source_provider",
            "target_provider",
            "source_provider_instance_id",
            "target_provider_instance_id",
          ],
        ],
        ["nodes", node, ["checkpoint_scope_id"]],
      ] as const) {
        const table = `orchestration_v2_projection_${suffix}`;
        assert.deepEqual(yield* sql`SELECT payload_json FROM ${sql(table)}`, [
          { payload_json: payload },
        ]);
        const columns = yield* sql<{
          readonly name: string;
        }>`SELECT name FROM pragma_table_info(${table})`;
        for (const column of droppedColumns) {
          assert.notInclude(
            columns.map(({ name }) => name),
            column,
            table,
          );
        }
      }
      assert.deepEqual(yield* sql`PRAGMA foreign_keys`, [{ foreign_keys: 1 }]);
      assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
      assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes existing outbox and recovery rows from migration 016", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 16 });
      const now = "2026-01-01T00:00:00.000Z";
      const reset = "2026-01-01T01:00:00.000Z";
      const cleanup = JSON.stringify({
        type: "thread.settle-cleanup",
        settledAtMs: Date.parse(now),
      });
      const recovery = JSON.stringify({ limitRecovery: { autoResume: true, resetAt: reset } });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, created_at, updated_at, payload_json)
        VALUES ('parent', 'project', 'Limited', ${now}, ${now}, ${recovery}),
               ('child', 'project', 'Completed', ${now}, ${now}, '{}'),
               ('unreadable', 'project', 'Damaged', ${now}, ${now}, '{broken')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers
          (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
        VALUES ('result', 'child', 'parent', 'subagent_result', 'pending', ${now},
                '{"type":"subagent_result","sourceThreadId":"child","targetThreadId":"parent","status":"pending"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status,
           available_at, created_at, updated_at, completed_at)
        VALUES ('next', 'cmd1', 'child', 'thread.settle-cleanup',
                ${cleanup}, 'pending',
                ${now}, ${now}, ${now}, NULL),
               ('done', 'cmd2', 'parent', 'run.finalize.recheck', '{"type":"run.finalize.recheck","runId":"run-1"}',
                'succeeded', ${now}, ${now}, ${now}, ${now})
      `;

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 17 }), [
        [17, "HotQueryOutboxAndRecoveryIndexes"],
      ]);
      assert.deepEqual(
        yield* sql`
          SELECT name FROM pragma_index_info('orchestration_v2_effect_outbox_claim_idx') ORDER BY seqno
        `,
        ["status", "available_at", "created_at", "effect_id"].map((name) => ({ name })),
      );
      assert.deepEqual(
        yield* sql`
          SELECT effect_id, status FROM orchestration_v2_effect_outbox ORDER BY effect_id
        `,
        [
          { effect_id: "done", status: "succeeded" },
          { effect_id: "next", status: "pending" },
        ],
      );
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.equal(
        yield* projections.getLimitRecoveryWakeAt(DateTime.makeUnsafe(now), false),
        Date.parse(reset),
      );
      assert.deepEqual(
        yield* sql`
          SELECT context_transfer_id FROM orchestration_v2_projection_context_transfers
          WHERE source_thread_id = 'child' AND target_thread_id = 'parent' AND type = 'subagent_result'
        `,
        [{ context_transfer_id: "result" }],
      );
      assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );

  it.effect("swaps the write-heavy indexes of a seeded migration 017 database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 17 });
      const now = "2026-01-01T00:00:00.000Z";
      const linked = JSON.stringify({ issues: [{ tracker: "github", key: "9" }] });
      yield* sql`
        INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
           command_id, actor_kind, payload_json, metadata_json, application_event_version)
        VALUES
          ('commanded', 'thread', 'thread', 0, 'thread.created', ${now}, 'cmd', 'client', '{}', '{}', 2),
          ('streamed', 'thread', 'thread', 1, 'message.updated', ${now}, NULL, 'provider', '{broken', '{}', 2)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json)
        VALUES ('linked', 'project', 'Linked', ${now}, ${now}, NULL, ${linked}),
               ('unlinked', 'project', 'Unlinked', ${now}, ${now}, NULL, '{"issues":[]}'),
               ('deleted', 'project', 'Deleted', ${now}, ${now}, ${now}, ${linked}),
               ('unreadable', 'project', 'Damaged', ${now}, ${now}, NULL, '{broken')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
        VALUES ('native', 'linked', 'node', 'claudeAgent', 'provider_native', 'running', ${now}, '{}'),
               ('settled', 'linked', 'node', 'claudeAgent', 'provider_native', 'completed', ${now}, '{}'),
               ('app', 'linked', 'node', 'codex', 'app_owned', 'running', ${now}, '{}')
      `;
      const indexes = sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name
      `;
      const before = yield* indexes;

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 18 }), [
        [18, "EventAndSessionIndexes"],
      ]);

      const after = yield* indexes;
      const names = (rows: typeof before) => new Set(rows.map((row) => row.name));
      const [had, has] = [names(before), names(after)];
      assert.deepEqual(
        before.filter((row) => !has.has(row.name)).map((row) => row.name),
        [
          "idx_orch_command_receipts_sequence",
          "idx_orch_events_stream_sequence",
          "orchestration_v2_projection_nodes_parent_idx",
          "orchestration_v2_projection_nodes_provider_turn_idx",
          "orchestration_v2_projection_turn_items_provider_turn_idx",
        ],
      );
      assert.deepEqual(
        after.filter((row) => !had.has(row.name)).map((row) => row.name),
        [
          "orchestration_v2_projection_provider_turns_running_idx",
          "orchestration_v2_projection_runs_restart_continuation_idx",
          "orchestration_v2_projection_subagents_running_native_idx",
          "orchestration_v2_projection_threads_issues_idx",
        ],
      );
      const kept = new Map(before.map((row) => [row.name, row.sql]));
      assert.deepEqual(
        after
          .filter((row) => kept.has(row.name) && kept.get(row.name) !== row.sql)
          .map((row) => row.name),
        ["idx_orch_events_command_id"],
      );

      // INDEXED BY fails unless SQLite can prove the partial predicate from the query's own terms.
      assert.deepEqual(
        yield* sql`SELECT event_id FROM orchestration_events
          INDEXED BY idx_orch_events_command_id WHERE command_id = ${"cmd"}`,
        [{ event_id: "commanded" }],
      );
      assert.deepEqual(
        yield* sql`SELECT subagent_id FROM orchestration_v2_projection_subagents
          INDEXED BY orchestration_v2_projection_subagents_running_native_idx
          WHERE origin = 'provider_native' AND status = 'running'`,
        [{ subagent_id: "native" }],
      );
      assert.deepEqual(
        yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_issues_idx
          WHERE deleted_at IS NULL
            AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.issues[0]') END) IS NOT NULL`,
        [{ thread_id: "linked" }],
      );
      assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes existing restart continuations and running turns from migration 017", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 17 });
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES
        ('cut', 'thread', 1, 'codex', 'cancelled', '2026-01-01', '{"startedAt":"2026-01-01"}'),
        ('next', 'thread', 2, 'codex', 'running', '2026-01-02', '{"restartContinuationOfRunId":"cut"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json) VALUES
        ('old', 'thread', 'provider', 'one', 1, 'completed', '{}'),
        ('live', 'thread', 'provider', 'two', 2, 'running', '{}')`;
      assert.deepEqual(
        yield* runMigrations({ toMigrationInclusive: 18 }),
        migrationManifest.slice(17, 18),
      );
      assert.deepEqual(
        yield* sql`
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_restart_continuation_idx
          WHERE thread_id = 'thread' AND json_valid(payload_json)
            AND json_extract(payload_json, '$.restartContinuationOfRunId') = 'cut'
        `,
        [{ run_id: "next" }],
      );
      assert.deepEqual(
        yield* sql`
          SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
            INDEXED BY orchestration_v2_projection_provider_turns_running_idx
          WHERE thread_id = 'thread' AND status = 'running'
        `,
        [{ provider_turn_id: "live" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades seeded 018 window indexes to the fresh schema without reading tool output",
    () =>
      Effect.gen(function* () {
        const schema = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ name: string; sql: string }>`
          SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name
        `;
        });
        const fresh = yield* runMigrations({ toMigrationInclusive: 19 }).pipe(
          Effect.andThen(schema),
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 18 });
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES ('a', 'thread', 'r', 1, 'root', 'codex', 'p', 'waiting', '{}'),
               ('b', 'thread', 's', 1, 'old', 'codex', 'p', 'completed', '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
        VALUES ('one', 'thread', 'p', 'root', 1, 'starting', '{}'),
               ('two', 'thread', 'p', 'old', 2, 'completed', '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, inline_work_output, payload_json)
        VALUES ('item', 'thread', 's', 1, 'dynamic_tool', 'completed', '2026-01-01', 1, '{broken'),
               ('other', 'thread', 's', 2, 'command_execution', 'completed', '2026-01-01', 0, '{}')`;
        const before = new Map((yield* schema).map(({ name, sql }) => [name, sql]));
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 19 }), [
          [19, "LiveWindowIndexes"],
        ]);
        const upgraded = yield* schema;
        assert.deepEqual(upgraded, fresh);
        for (const index of upgraded) {
          if (before.get(index.name) !== index.sql)
            assert.notMatch(index.sql, /payload_json|json_|delegated_metadata/i);
        }
        assert.deepEqual(
          yield* sql`SELECT root_node_id FROM orchestration_v2_projection_run_attempts
        INDEXED BY orchestration_v2_projection_run_attempts_live_idx
        WHERE thread_id = 'thread' AND status IN ('pending','starting','running','waiting')`,
          [{ root_node_id: "root" }],
        );
        assert.deepEqual(
          yield* sql`SELECT node_id FROM orchestration_v2_projection_provider_turns
        INDEXED BY orchestration_v2_projection_provider_turns_live_idx
        WHERE thread_id = 'thread' AND status IN ('starting','running','waiting')`,
          [{ node_id: "root" }],
        );
        assert.deepEqual(
          yield* sql`SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
        WHERE thread_id = 'thread' AND run_id = 's' AND status = 'completed' AND inline_work_output = 1`,
          [{ turn_item_id: "item", payload_json: "{broken" }],
        );
        assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "adds thread watches and Chief of Staff indexes to a seeded migration 019 database",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 19 });
        const now = "2026-01-01T00:00:00.000Z";
        const chief = '{"chiefOfStaffScope":"project"}';
        const launched = '{"launchedByThreadId":"chief"}';
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json)
        VALUES ('chief', 'project', 'Chief', ${now}, ${now}, NULL, ${chief}),
               ('old-chief', 'project', 'Deleted chief', ${now}, ${now}, ${now}, ${chief}),
               ('launched', 'project', 'Launched', ${now}, ${now}, NULL, ${launched}),
               ('plain', 'project', 'Plain', ${now}, ${now}, NULL, '{}'),
               ('unreadable', 'project', 'Damaged', ${now}, ${now}, NULL, '{broken')
      `;
        const schema = sql<{ readonly type: string; readonly name: string }>`
        SELECT type, name FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name
      `;
        const before = new Set((yield* schema).map(({ name }) => name));

        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 20 }), [
          [20, "ChiefOfStaffAndThreadWatches"],
        ]);
        assert.deepEqual(
          (yield* schema).filter(({ name }) => !before.has(name)),
          [
            { type: "index", name: "orchestration_v2_thread_watches_target_state_idx" },
            { type: "index", name: "orchestration_v2_thread_watches_watcher_group_idx" },
            { type: "index", name: "orchestration_v2_thread_watches_watcher_state_idx" },
            { type: "index", name: "orchestration_v2_threads_cos_scope_idx" },
            { type: "index", name: "orchestration_v2_threads_launched_by_idx" },
            { type: "table", name: "orchestration_v2_thread_watches" },
          ],
        );
        assert.deepEqual(
          yield* sql`
          SELECT thread_id FROM orchestration_v2_projection_threads
            INDEXED BY orchestration_v2_threads_cos_scope_idx
          WHERE project_id = 'project' AND deleted_at IS NULL AND json_valid(payload_json)
            AND json_extract(payload_json, '$.chiefOfStaffScope') IS NOT NULL
        `,
          [{ thread_id: "chief" }],
        );
        assert.deepEqual(
          yield* sql`
          SELECT thread_id FROM orchestration_v2_projection_threads
            INDEXED BY orchestration_v2_threads_launched_by_idx
          WHERE deleted_at IS NULL AND json_valid(payload_json)
            AND json_extract(payload_json, '$.launchedByThreadId') = 'chief'
        `,
          [{ thread_id: "launched" }],
        );
        // A damaged payload written after the upgrade must stay outside the expression indexes too.
        yield* sql`
        UPDATE orchestration_v2_projection_threads SET payload_json = '{broken'
        WHERE thread_id = 'launched'
      `;

        yield* sql`
        INSERT INTO orchestration_v2_thread_watches
          (watch_id, watcher_thread_id, target_thread_id, target_run_id, state, created_at, updated_at)
        VALUES ('watch', 'chief', 'plain', 'run', 'active', ${now}, ${now})
      `;
        assert.deepEqual(
          yield* sql`
          SELECT wake_group, notify_on_blocked, notified_blocker_ids_json
          FROM orchestration_v2_thread_watches
        `,
          [{ wake_group: null, notify_on_blocked: 1, notified_blocker_ids_json: "[]" }],
        );
        yield* sql`UPDATE orchestration_v2_thread_watches SET state = 'unknown'`.pipe(Effect.flip);
        assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("adds a single inactive drain row to a migration 005 database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 5 });
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 6 }), [[6, "DrainState"]]);
      assert.deepEqual(yield* sql`SELECT * FROM server_drain_state`, [
        {
          id: 1,
          draining: 0,
          requested_at: null,
          deadline_at: null,
          staged_release: null,
          previous_release: null,
          reason: null,
        },
      ]);
      assert.isTrue(
        yield* sql`INSERT INTO server_drain_state (id) VALUES (2)`.pipe(Effect.isFailure),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a migration 006 database with a live wave", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 6 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_waves (
          wave_id, thread_id, parent_run_id, parent_node_id, client_request_id, request_fingerprint,
          status, max_parallel, wake_policy, total_members, settled_members, failed_members, created_at
        ) VALUES ('legacy-wave', 'parent', 'run', 'node', 'request', 'hash',
          'running', 1, 'all_settled', 1, 0, 0, '2026-01-01T00:00:00Z')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_wave_members (
          wave_id, seat_index, seat_id, parent_thread_id, resolved_target_json, status
        ) VALUES ('legacy-wave', 0, 'legacy-wave:0', 'parent', '{}', 'scheduled')
      `;
      assert.deepEqual(yield* runMigrations(), migrationManifest.slice(6));
      assert.deepEqual(
        yield* sql`
        SELECT wave.status, wave.synthesis_start_policy, wave.synthesis_skip_reason, member.status AS member_status
        FROM orchestration_v2_projection_waves wave
        JOIN orchestration_v2_projection_wave_members member USING (wave_id)
      `,
        [
          {
            status: "running",
            synthesis_start_policy: null,
            synthesis_skip_reason: null,
            member_status: "scheduled",
          },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("backfills started runs from a Wave database without inventing usage", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 4 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('child', 'project', 'Delegate', 'codex', 'approval-required', 'default',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z',
          '{"lineage":{"parentThreadId":"parent"}}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, completed_at, payload_json)
        VALUES ('known', 'child', 1, 'codex', 'codex-dev', 'completed',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z',
          '{"startedAt":"2026-01-01T00:00:00.000Z","modelSelection":{"model":"model"}}'),
          ('queued', 'child', 2, 'codex', 'codex-dev', 'queued',
          '2026-01-01T00:00:00.000Z', NULL, '{}')
      `;
      assert.deepEqual(yield* runMigrations(), migrationManifest.slice(4));
      assert.deepEqual(
        yield* sql`
        SELECT run_id, parent_thread_id, provider_instance_id, model, duration_ms, usage_status,
          turn_count, input_tokens, cached_input_tokens, output_tokens
        FROM orchestration_v2_run_ledger
      `,
        [
          {
            run_id: "known",
            parent_thread_id: "parent",
            provider_instance_id: "codex-dev",
            model: "model",
            duration_ms: 1000,
            usage_status: "unknown",
            turn_count: null,
            input_tokens: null,
            cached_input_tokens: null,
            output_tokens: null,
          },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "creates the expected orchestration_events indexes without the unused correlation index",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

        const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
        const indexNames = indexes.map((row) => row.name);
        assert.notInclude(indexNames, "idx_orch_events_correlation_id");
        assert.notInclude(indexNames, "idx_orch_events_stream_sequence");
        for (const kept of [
          "idx_orch_events_stream_version",
          "idx_orch_events_command_id",
          "idx_orchestration_events_agent_stream_sequence",
        ]) {
          assert.include(indexNames, kept);
        }
        const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
        assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "updates only indexes when upgrading migration 002 with malformed projection data and a relative settled date",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 2 });
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES
            ('broken', 'project', 'Broken', 'codex', 'full-access', 'default',
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{broken'),
            ('relative-date', 'project', 'Relative date', 'codex', 'full-access', 'default',
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
              '{"settledOverride":"settled","settledAt":"now"}')
        `;
        const schema = sql<{
          readonly name: string;
          readonly type: string;
          readonly rootpage: number;
          readonly sql: string | null;
        }>`
          SELECT name, type, rootpage, sql FROM sqlite_schema ORDER BY name
        `;
        const before = yield* schema;
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 3 }), [
          [3, "PerformanceHotQueryIndexes"],
        ]);
        const after = yield* schema;
        const originalNames = new Set(before.map((row) => row.name));
        assert.deepEqual(
          after.filter((row) => originalNames.has(row.name)),
          before.filter((row) => row.name !== "idx_orchestration_events_streaming_snapshots"),
        );
        const added = after.filter((row) => !originalNames.has(row.name));
        assert.lengthOf(added, 5);
        assert.isTrue(added.every((row) => row.type === "index"));
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 4 }), [[4, "Waves"]]);
        const withWaves = yield* schema;
        const waveColumns = yield* sql<{ readonly name: string; readonly notnull: number }>`
          PRAGMA table_info(orchestration_v2_projection_waves)
        `;
        assert.deepEqual(
          waveColumns
            .filter(({ name }) => name === "parent_run_id" || name === "client_request_id")
            .map(({ name, notnull }) => [name, notnull]),
          [
            ["parent_run_id", 1],
            ["client_request_id", 1],
          ],
        );
        assert.deepEqual(
          withWaves.filter((row) => after.some(({ name }) => name === row.name)),
          after,
        );
        assert.deepEqual(
          withWaves
            .filter((row) => row.type === "table" && !after.some(({ name }) => name === row.name))
            .map(({ name }) => name),
          ["orchestration_v2_projection_wave_members", "orchestration_v2_projection_waves"],
        );
        assert.deepEqual(
          yield* sql`SELECT payload_json FROM orchestration_v2_projection_threads ORDER BY thread_id`,
          [
            { payload_json: "{broken" },
            { payload_json: '{"settledOverride":"settled","settledAt":"now"}' },
          ],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "fails hard on divergent migration history such as unknown or stock T3 migrations",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`CREATE TABLE retained (value TEXT)`;
        yield* sql`INSERT INTO retained VALUES ('keep')`;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 5`;
        const gap = sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
        const before = yield* gap;
        assert.lengthOf(before, migrationManifest.length - 1);
        const gapError = yield* runMigrations().pipe(Effect.flip);
        assert.equal(gapError._tag, "MigrationError");
        assert.include(gapError.message, "6:DrainState (expected migration 5)");
        assert.deepEqual(yield* gap, before);
        assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (5, 'RunLedger')`;
        yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerMigration')
      `;

        const unknownError = yield* runMigrations().pipe(Effect.flip);
        assert.equal(unknownError._tag, "MigrationError");
        assert.include(unknownError.message, "diverges from Hobotnica's clean-break schema");
        assert.include(unknownError.message, `${newerMigrationId}:NewerMigration`);

        yield* sql`DELETE FROM effect_sql_migrations`;
        yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (1, 'Initial')
      `;
        const stockError = yield* runMigrations().pipe(Effect.flip);
        assert.equal(stockError._tag, "MigrationError");
        assert.include(stockError.message, "1:Initial (this build: HobotnicaInitial)");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
