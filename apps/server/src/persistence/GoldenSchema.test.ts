import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/codexIdentity.ts";
import * as KeepAwake from "../background/KeepAwake.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistryTestkit from "../orchestration-v2/ProviderAdapterRegistry.testkit.ts";
import { buildBoundedThreadProjection } from "../orchestration-v2/threadHistoryPaging.ts";
import * as ThreadManagementServiceTestkit from "../orchestration-v2/ThreadManagementService.testkit.ts";
import * as ProjectionReplay from "../orchestration-v2/testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import * as SqliteTestkit from "./Sqlite.testkit.ts";
import { turnItemFixture } from "../orchestration-v2/testkit/OrchestrationBuilders.ts";

const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

const DROPPED_1A_TABLES = [
  "orchestration_v2_projection_checkpoints",
  "orchestration_v2_thread_launch_workflows",
  "orchestration_v2_events",
  "orchestration_v2_command_receipts",
  "orchestration_v2_legacy_imports",
  "projection_threads",
  "projection_thread_messages",
  "projection_thread_sessions",
  "projection_thread_pull_requests",
] as const;

const DROPPED_1B_TABLES = [
  "scheduled_tasks",
  "scheduled_task_webhook_deliveries",
  "scheduled_task_webhook_pending",
  "scheduled_task_webhook_relay_deliveries",
  "scheduled_task_webhook_replay_keys",
  "mcp_app_model_context",
  "pull_request_files_viewed",
  "pull_request_review_guides",
  "workflow_hooks",
  "workflow_mail",
  "workflow_marks",
  "workflow_pool_places",
  "workflow_run_references",
  "workflow_runs",
  "workflow_signals",
  "workflow_steps",
  "workflow_store",
  "workflow_triggers",
  "workflow_waits",
] as const;

const DROPPED_1C_TABLES = ["auth_connect_devices", "auth_pairing_links", "auth_sessions"] as const;

const EXPECTED_TRIGGERS = [
  "orchestration_v2_message_search_delete",
  "orchestration_v2_message_search_insert",
  "orchestration_v2_message_search_update",
  "orchestration_v2_turn_item_search_delete",
  "orchestration_v2_turn_item_search_insert",
  "orchestration_v2_turn_item_search_update",
  "orchestration_v2_subagent_message_search_delete",
  "orchestration_v2_subagent_message_search_insert",
  "orchestration_v2_subagent_message_search_update",
  "orchestration_v2_turn_item_counts_delete",
  "orchestration_v2_turn_item_counts_insert",
  "orchestration_v2_turn_item_counts_update",
  "orchestration_v2_thread_item_counts_count_delete",
  "orchestration_v2_thread_item_counts_count_insert",
  "orchestration_v2_thread_item_counts_count_update",
  "orchestration_v2_thread_item_counts_run_delete",
  "orchestration_v2_thread_item_counts_run_insert",
] as const;

function collectSourceTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "Migrations") continue;
      results.push(...collectSourceTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      results.push(full);
    }
  }
  return results;
}

function scanIndexedByHints(serverSrcDir: string): ReadonlySet<string> {
  const discovered = new Set<string>();
  const literalRegex = /\bINDEXED BY\s+([A-Za-z0-9_]+)/g;
  const recentRunIndexRegex = /\brecentRunIndex\(\s*["']([A-Za-z0-9_]+)["']\s*\)/g;
  for (const file of collectSourceTsFiles(serverSrcDir)) {
    const content = NodeFS.readFileSync(file, "utf8");
    for (const match of content.matchAll(literalRegex)) {
      if (match[1]) discovered.add(match[1]);
    }
    for (const match of content.matchAll(recentRunIndexRegex)) {
      if (match[1]) discovered.add(`orchestration_v2_projection_${match[1]}`);
    }
  }
  return discovered;
}

function makeLifecycleAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly replyText: string;
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(
                  `provider-thread:${input.driver}:${threadInput.threadId}`,
                ),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: `native:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          compactThread: (turnInput) => runtime.startTurn(turnInput),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              const eventTime = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: "completed",
                    startedAt: eventTime,
                    completedAt: eventTime,
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: turnItemFixture({
                    id: TurnItemId.make(
                      `turn-item:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: "completed",
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: input.replyText,
                    streaming: false,
                  }),
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ];
              for (const event of providerEvents) {
                yield* Queue.offer(events, event);
              }
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          forkThread: () => Effect.die("forkThread unused"),
        };
        return runtime;
      }),
  };
}

const checkPlan = Effect.fnUntraced(function* <A, E>(
  operation: Effect.Effect<A, E>,
  index: string,
  queryFragment = "",
  ...otherSeeks: string[]
) {
  const sql = yield* SqlClient.SqlClient;
  const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
  yield* operation.pipe(
    Effect.provideService(Statement.CurrentTransformer, (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes(queryFragment)) statements.push(compiled);
      return Effect.succeed(statement);
    }),
  );
  assert.lengthOf(statements, 1);
  const [query, params] = statements[0]!;
  const plan = yield* sql.unsafe<{ parent: number; detail: string }>(
    `EXPLAIN QUERY PLAN ${query}`,
    params,
  );
  const scan = plan.find((row) => row.detail.includes(index));
  assert.isDefined(scan, JSON.stringify(plan));
  for (const seek of otherSeeks) {
    assert.isTrue(
      plan.some(({ detail }) => detail.includes(seek)),
      JSON.stringify(plan),
    );
  }
  // Delegated admission ranks its own queues in separate subqueries.
  const siblings = plan.filter((row) => row.parent === scan!.parent);
  return siblings.map((row) => row.detail).join("\n");
});

const checkRecordPlans = Effect.fnUntraced(function* (
  threadId: ThreadId,
  runId: RunId,
  otherRunId: RunId,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const byId = { providerTurnIds: [ProviderTurnId.make("turn:golden")] };
  const byAttempt = { providerTurnAttemptIds: [RunAttemptId.make("attempt:golden")] };
  const byThread = { providerTurnThreadIds: [ProviderThreadId.make("provider-thread:golden")] };
  const usage = { latestProviderTurnUsageOnly: true } as const;
  const recent = {
    sinceLastCompaction: { keepMessageId: MessageId.make("msg:golden-idx:1"), keepRunIds: [] },
  };
  for (const specific of [undefined, byId, byAttempt, { ...byId, ...byAttempt }]) {
    for (const threads of [undefined, byThread]) {
      for (const extra of [undefined, usage, recent, { ...usage, ...recent }]) {
        const seek = threads ? "thread_id=? AND provider_thread_id=?" : "thread_id=?";
        const plan = yield* checkPlan(
          store.getThreadRecords(threadId, ["providerTurns"], {
            runningProviderTurnsOnly: true,
            ...specific,
            ...threads,
            ...extra,
          }),
          specific
            ? "SEARCH orchestration_v2_projection_provider_turns "
            : `provider_turns_running_idx (${seek})`,
          "FROM orchestration_v2_projection_provider_turns",
        );
        if (specific) assert.notInclude(plan, "provider_turns_running_idx");
      }
    }
  }

  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET run_id = NULL, payload_json = json_set(payload_json, '$.runId', NULL)
    WHERE run_id = ${otherRunId} AND type = 'user_message'
  `;
  const { turnItems } = yield* store.getThreadRecords(threadId, ["turnItems"]);
  const byNode = { turnItemNodeIds: [NodeId.make("node:golden-idx:1")] };
  const byRequest = { turnItemRequestIds: [RuntimeRequestId.make("request:golden")] };
  const runLists = [undefined, [runId], [null], [runId, otherRunId], [runId, null, runId]] as const;
  for (const single of [false, true]) {
    for (const runs of runLists) {
      for (const [types, statuses, keys] of [
        [false, false, ""],
        [false, true, "thread_id=?"],
        [true, false, "thread_id=? AND type=?"],
        [true, true, "thread_id=? AND type=? AND status=?"],
      ] as const) {
        if (!single && !runs && !types && !statuses) continue;
        const filter: ProjectionStore.ProjectionRecordFilter = {
          ...(single && { turnItemRunId: runId }),
          ...(runs && { turnItemRunIds: runs }),
          ...(types && { turnItemTypes: ["user_message"] as const }),
          ...(statuses && { turnItemStatuses: ["completed"] as const }),
        };
        const expected = turnItems.filter(
          (item) =>
            (!single || item.runId === runId) &&
            (!runs || runs.some((id) => id === item.runId)) &&
            (!types || item.type === "user_message") &&
            (!statuses || item.status === "completed"),
        );
        const read = (extra: ProjectionStore.ProjectionRecordFilter) =>
          store.getThreadRecords(threadId, ["turnItems"], { ...filter, ...extra });
        yield* checkPlan(
          read({}).pipe(Effect.map((records) => assert.deepEqual(records.turnItems, expected))),
          single || runs
            ? "turn_items_thread_run_idx (thread_id=? AND run_id=?)"
            : `COVERING INDEX orchestration_v2_projection_turn_items_thread_type_idx (${keys})`,
          "SELECT turn_item_id, payload_json",
        );
        assert.deepEqual((yield* read(byNode)).turnItems, expected);
        assert.isEmpty((yield* read(byRequest)).turnItems);
        assert.isEmpty((yield* read({ ...byNode, ...byRequest })).turnItems);
      }
    }
  }
});

describe("GoldenSchema", () => {
  it.effect("omits the retired storage tables and indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retired = yield* sql`
        SELECT name FROM sqlite_schema WHERE name IN (
          'issue_tracker_accounts',
          'issue_tracker_bindings',
          'layout_command_approvals',
          'provider_session_runtime',
          'orchestration_v2_turn_checkpoints',
          'orchestration_v2_checkpoint_operations',
          'orchestration_v2_verification_logs',
          'orchestration_v2_projection_checkpoint_scopes_parent_idx',
          'idx_orch_command_receipts_sequence',
          'idx_orch_events_stream_sequence',
          'orchestration_v2_projection_nodes_parent_idx',
          'orchestration_v2_projection_nodes_provider_turn_idx',
          'orchestration_v2_projection_turn_items_provider_turn_idx'
        )
      `;
      assert.deepEqual(retired, []);
    }).pipe(Effect.provide(SqliteTestkit.layerMemoryFreshMigrations)),
  );

  it.effect(
    "executes every real production INDEXED BY query against a fresh golden-schema database",
    () => {
      const serverSrcDir = NodePath.resolve(import.meta.dirname, "..");
      const discovered = scanIndexedByHints(serverSrcDir);
      assert.isAtLeast(discovered.size, 26);
      assert.isTrue(
        discovered.has("sqlite_autoindex_orchestration_v2_projection_nodes_1"),
        "expected PK autoindex hint on orchestration_v2_projection_nodes to be discovered",
      );

      const executedHints = new Set<string>();
      const preparedIndexedSql = new Map<string, string>();
      const originalPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
      const prepareSpy = vi
        .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
        .mockImplementation(function (this: NodeSqlite.DatabaseSync, sqlText: string) {
          const stmt = originalPrepare.call(this, sqlText);
          for (const match of sqlText.matchAll(/\bINDEXED BY\s+"?([A-Za-z0-9_]+)"?/gi)) {
            if (match[1]) {
              executedHints.add(match[1]);
              if (!preparedIndexedSql.has(match[1])) {
                preparedIndexedSql.set(match[1], sqlText);
              }
            }
          }
          return stmt;
        });

      const layerDb = SqliteTestkit.layerMemoryFreshMigrations;
      const layerEventStore = OrchestrationEventStore.layer.pipe(Layer.provide(layerDb));
      const layerProjectionStore = ProjectionStore.layer.pipe(Layer.provide(layerDb));
      const layerMaintenance = ProjectionMaintenance.layer.pipe(Layer.provide(layerDb));
      const layerReplay = ProjectionReplay.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerDb,
            layerProjectionStore,
            EventStore.layerFromOrchestrationEventStore.pipe(Layer.provide(layerEventStore)),
          ),
        ),
      );
      const layerSuite = Layer.mergeAll(
        layerDb,
        layerEventStore,
        layerProjectionStore,
        layerMaintenance,
        layerReplay,
      );

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const appEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const replay = yield* ProjectionReplay.ProjectionReplay;

        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.4" };
        const projectId = ProjectId.make("project:golden-idx");
        const threadId = ThreadId.make("thread:golden-idx");
        const forkThreadId = ThreadId.make("thread:golden-idx-fork");
        const deletedThreadId = ThreadId.make("thread:golden-idx-deleted");
        const commandId = CommandId.make("cmd:golden-idx");
        const runCompletedId = RunId.make("run:golden-idx:1");
        const runRolledBackId = RunId.make("run:golden-idx:2");
        const runQueuedId = RunId.make("run:golden-idx:3");
        const runNotifId = RunId.make("run:golden-idx:4");
        const msg1Id = MessageId.make("msg:golden-idx:1");
        const msg2Id = MessageId.make("msg:golden-idx:2");

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            scripts_json, created_at, updated_at, deleted_at
          ) VALUES (
            ${projectId}, 'Golden Index Project', ${process.cwd()},
            ${JSON.stringify(modelSelection)}, '[]', ${nowIso}, ${nowIso}, NULL
          )
        `;

        const threadPayload = (overrides: Record<string, unknown> = {}) =>
          JSON.stringify({
            id: threadId,
            projectId,
            title: "Golden index thread",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: threadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: nowIso,
            updatedAt: nowIso,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            ...overrides,
          });

        const baseThreadEvent = {
          id: EventId.make("evt:golden-idx:create"),
          type: "thread.created" as const,
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId,
            title: "Golden index thread",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: threadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdBy: "user" as const,
            creationSource: "web" as const,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        };
        const createdStored = yield* appEvents.appendAgentEvents({
          commandId,
          events: [baseThreadEvent],
        });
        yield* projectionStore.apply(createdStored[0]!.event);

        // Seed a fork thread (triggers selectShellRunItemCounts) and a deleted thread (triggers purge).
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, provider_instance_id, fork_run_ids_json, created_at, updated_at,
            archived_at, deleted_at, payload_json
          ) VALUES (
            ${forkThreadId}, ${projectId}, 'Fork thread', ${instanceId}, ${JSON.stringify([runCompletedId])}, ${nowIso}, ${nowIso},
            NULL, NULL,
            ${threadPayload({
              id: forkThreadId,
              title: "Fork thread",
              lineage: {
                rootThreadId: threadId,
                parentThreadId: threadId,
                relationshipToParent: "fork",
              },
              forkedFrom: {
                type: "run",
                threadId,
                runId: runCompletedId,
                ordinal: 1,
              },
            })}
          ), (
            ${deletedThreadId}, ${projectId}, 'Deleted thread to purge', ${instanceId},
            NULL, ${nowIso}, ${nowIso},
            NULL, ${nowIso},
            ${threadPayload({
              id: deletedThreadId,
              title: "Deleted thread to purge",
              lineage: {
                rootThreadId: deletedThreadId,
                parentThreadId: null,
                relationshipToParent: null,
              },
              deletedAt: nowIso,
            })}
          )
        `;
        const deletedThreadPayload = threadPayload({
          id: deletedThreadId,
          title: "Deleted thread to purge",
          lineage: {
            rootThreadId: deletedThreadId,
            parentThreadId: null,
            relationshipToParent: null,
          },
          deletedAt: nowIso,
        });
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'evt:deleted:1', 'thread', ${deletedThreadId}, 0, 'thread.created', ${nowIso},
            'server', ${deletedThreadPayload}, '{}', 2
          ), (
            'evt:deleted:2', 'thread', ${deletedThreadId}, 1, 'thread.deleted', ${nowIso},
            'server', ${deletedThreadPayload}, '{}', 2
          )
        `;

        const makeRunPayload = (id: RunId, ordinal: number, status: string) =>
          JSON.stringify({
            id,
            threadId,
            ordinal,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: msg1Id,
            rootNodeId: null,
            activeAttemptId: null,
            status,
            requestedAt: nowIso,
            startedAt: status === "queued" ? null : nowIso,
            completedAt: status === "queued" ? null : nowIso,
            ...(status === "rolled_back" ? { rolledBackAt: nowIso } : {}),
            contextHandoffId: null,
          });

        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, completed_at, rolled_back_at, payload_json
          ) VALUES
            (${runCompletedId}, ${threadId}, 1, 'codex', 'completed', ${nowIso}, ${nowIso}, NULL, ${makeRunPayload(runCompletedId, 1, "completed")}),
            (${runRolledBackId}, ${threadId}, 2, 'codex', 'rolled_back', ${nowIso}, ${nowIso}, ${nowIso}, ${makeRunPayload(runRolledBackId, 2, "rolled_back")}),
            (${runQueuedId}, ${threadId}, 3, 'codex', 'queued', ${nowIso}, NULL, NULL, ${makeRunPayload(runQueuedId, 3, "queued")}),
            (${runNotifId}, ${threadId}, 4, 'codex', 'completed', ${nowIso}, ${nowIso}, NULL, ${makeRunPayload(runNotifId, 4, "completed")})
        `;

        const baseItem = (
          id: string,
          runId: RunId,
          ordinal: number,
          type: string,
          status: string,
          extra: Record<string, unknown>,
        ) =>
          JSON.stringify({
            id,
            threadId,
            runId,
            nodeId: NodeId.make("node:golden-idx:1"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status,
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type,
            ...extra,
          });

        const itemUser1 = baseItem(
          "item:golden:1",
          runCompletedId,
          1,
          "user_message",
          "completed",
          {
            messageId: msg1Id,
            text: "First prompt for golden index verification",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
          },
        );
        const itemCompaction = baseItem(
          "item:golden:2",
          runCompletedId,
          2,
          "compaction",
          "completed",
          {
            driver: "codex",
            summary: "Compacted earlier history",
          },
        );
        const itemNotif = baseItem("item:golden:3", runNotifId, 3, "notification", "completed", {
          source: { kind: "delegated_task", taskIds: [] },
          outcome: "completed",
          summary: "Background wakeup notice",
        });
        const itemUser2 = baseItem("item:golden:4", runNotifId, 4, "user_message", "completed", {
          messageId: msg2Id,
          text: "Second prompt after compaction",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
        });
        const itemInterruptResult = baseItem(
          "item:golden:5",
          runNotifId,
          5,
          "run_interrupt_result",
          "interrupted",
          {
            message: "Interrupted by user",
          },
        );
        const itemAssistant2 = baseItem(
          "item:golden:6",
          runNotifId,
          6,
          "assistant_message",
          "completed",
          {
            messageId: MessageId.make("msg:golden-idx:assistant-2"),
            text: "Final assistant response",
            streaming: false,
          },
        );

        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json
          ) VALUES
            ('item:golden:1', ${threadId}, ${runCompletedId}, 'node:golden-idx:1', 1, 'user_message', 'completed', ${nowIso}, ${itemUser1}),
            ('item:golden:2', ${threadId}, ${runCompletedId}, 'node:golden-idx:1', 2, 'compaction', 'completed', ${nowIso}, ${itemCompaction}),
            ('item:golden:3', ${threadId}, ${runNotifId}, 'node:golden-idx:1', 3, 'notification', 'completed', ${nowIso}, ${itemNotif}),
            ('item:golden:4', ${threadId}, ${runNotifId}, 'node:golden-idx:1', 4, 'user_message', 'completed', ${nowIso}, ${itemUser2}),
            ('item:golden:5', ${threadId}, ${runNotifId}, 'node:golden-idx:1', 5, 'run_interrupt_result', 'interrupted', ${nowIso}, ${itemInterruptResult}),
            ('item:golden:6', ${threadId}, ${runNotifId}, 'node:golden-idx:1', 6, 'assistant_message', 'completed', ${nowIso}, ${itemAssistant2})
        `;

        const makeMessagePayload = (id: MessageId, runId: RunId, text: string) =>
          JSON.stringify({
            id,
            threadId,
            runId,
            nodeId: NodeId.make("node:golden-idx:1"),
            role: "user",
            text,
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES
            (${msg1Id}, ${threadId}, ${runCompletedId}, 'node:golden-idx:1', 'user', 0, ${nowIso}, ${nowIso}, ${makeMessagePayload(msg1Id, runCompletedId, "First prompt for golden index verification")}),
            (${msg2Id}, ${threadId}, ${runNotifId}, 'node:golden-idx:1', 'user', 0, ${nowIso}, ${nowIso}, ${makeMessagePayload(msg2Id, runNotifId, "Second prompt after compaction")})
        `;

        // 1. OrchestrationEventStore INDEXED BY queries (including streaming snapshot sweep).
        yield* appEvents.appendAgentEvents({
          events: [
            {
              id: EventId.make("evt:golden-idx:stream-1"),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                createdBy: "agent",
                creationSource: "provider",
                id: msg1Id,
                threadId,
                runId: null,
                nodeId: null,
                role: "assistant",
                text: "streaming partial",
                attachments: [],
                streaming: true,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("evt:golden-idx:stream-final"),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                createdBy: "agent",
                creationSource: "provider",
                id: msg1Id,
                threadId,
                runId: null,
                nodeId: null,
                role: "assistant",
                text: "finalized",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* appEvents.readAgentEvents({ commandId }).pipe(Stream.runDrain);
        yield* appEvents
          .readApplicationEvents({ afterSequence: 0, throughSequence: 100 })
          .pipe(Stream.runDrain);
        yield* appEvents.getReplayStats({ afterSequence: 0, throughSequence: 100 });
        yield* appEvents.latestAgentSequence();
        yield* appEvents.latestAgentSequence(threadId);
        yield* appEvents.latestApplicationSequence;

        // 2. ThreadFind + ProjectionReplay + ProjectionMaintenance INDEXED BY queries.
        yield* projectionStore.searchThread({ threadId, query: "prompt" });
        yield* replay.verify;
        yield* maintenance.pruneEventStore();
        yield* maintenance.purgeDeletedThread(deletedThreadId);

        // Match Sqlite.layerSetup after it discards stale planner statistics.
        yield* sql`ANALYZE`;
        yield* sql`DELETE FROM sqlite_stat1`;
        yield* sql`ANALYZE sqlite_schema`;

        // 3. ProjectionStoreV2 INDEXED BY queries across all dynamic filter/window/shell/recovery paths.
        yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "nodes", "messages", "subagents", "providerThreads", "turnItems"],
          {
            sinceLastCompaction: { keepMessageId: msg1Id, keepRunIds: [] },
            omitSettledLeafNodes: true,
            omitSettledSubagentRecords: true,
            omitSettledSubagents: true,
          },
        );
        yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [runCompletedId],
          includeRestartContinuations: true,
        });
        yield* projectionStore.getThreadRecords(threadId, ["messages"]);
        yield* projectionStore.getTurnStartContext(threadId, runCompletedId);
        yield* projectionStore.getRuntimeRecoveryProjection(threadId);
        yield* checkPlan(
          projectionStore.getShellSnapshot(),
          "SEARCH compaction USING INDEX orchestration_v2_projection_turn_items_thread_type_idx (thread_id=? AND type=? AND status=?)",
          "AS latest_run_stop_requested",
        );
        yield* projectionStore.getSettlementCandidates();
        yield* projectionStore.listActiveShellIndex();
        for (const lookup of [{ scope: "global" }, { scope: "project", projectId }] as const) {
          yield* projectionStore.findChiefOfStaffThreadId(lookup);
          yield* projectionStore.listChiefOfStaffThreadIds(lookup);
        }
        yield* projectionStore.listChiefOfStaffByProject();
        yield* projectionStore.countActiveLaunchedByThreadId(threadId);
        yield* ProjectionStore.listActivePendingOperatorActions;
        yield* projectionStore.getUsageLimitObservations(now);
        yield* KeepAwake.hasActiveWork;

        // 4. Local timeline window & history paging INDEXED BY queries.
        yield* checkPlan(
          projectionStore.getThreadSnapshotWindow(threadId, {
            rowLimit: 2,
            userTurnLimit: 1,
            deferWork: true,
          }),
          "SEARCH first USING INDEX orchestration_v2_projection_turn_items_run_ordinal_idx (run_id=?)",
          "MIN(first.ordinal)",
        );
        const snapshotWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: 2,
        });
        const bounded = buildBoundedThreadProjection({
          projection: snapshotWindow.projection,
          snapshotSequence: snapshotWindow.snapshotSequence,
          policy: { maxItems: 1, maxTurnItems: 1, maxEncodedBytes: 1_048_576 },
        });
        assert.isNotNull(bounded.historyCursor);
        yield* projectionStore.getThreadHistoryPage(
          threadId,
          bounded.historyCursor!,
          undefined,
          false,
          "deferred",
        );
        yield* projectionStore.getThreadHistoryPage(
          threadId,
          bounded.historyCursor!,
          "item:golden:5",
          true,
          "work",
        );
        // A jump selects from the full timeline, then seeks inline output for the page's runs.
        yield* projectionStore.getThreadHistoryPage(
          threadId,
          bounded.historyCursor!,
          "item:golden:1",
          false,
          "deferred",
        );
        const delegatedThreadId = ThreadId.make("thread:golden-idx:delegated");
        const parent = yield* projectionStore.getThread(threadId);
        yield* projectionStore.apply({
          type: "thread.created",
          id: EventId.make("event:golden-idx:delegated"),
          threadId: delegatedThreadId,
          occurredAt: now,
          forkSourceRunIds: [runCompletedId],
          payload: {
            ...parent,
            id: delegatedThreadId,
            contextForkSource: { threadId, runId: runCompletedId },
          },
        });
        const clear = (yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [runNotifId],
        })).runs[0]!;
        for (const status of ["completed", "rolled_back"] as const) {
          yield* projectionStore.apply({
            id: EventId.make(`event:golden-idx:clear:${status}`),
            type: "run.updated",
            threadId,
            runId: clear.id,
            occurredAt: now,
            payload: { ...clear, freshContext: true, status },
          });
          const delegated = yield* projectionStore.getTimelinePage(delegatedThreadId, { limit: 0 });
          assert.equal(delegated.totalItems, status === "completed" ? 0 : 1);
        }
        const restored = yield* projectionStore.getTimelinePage(delegatedThreadId, { limit: 1 });
        assert.deepEqual(
          restored.items.map(({ item }) => item.runId),
          [runCompletedId],
        );
        yield* checkPlan(
          projectionStore.getDelegatedForkHistory(
            yield* projectionStore.getThread(delegatedThreadId),
          ),
          "idx_orchestration_events_agent_stream_sequence (stream_id=?)",
          "WITH pinned_items",
          // COUNT can use a covering seek while the item ID lookup still walks the whole thread.
          "USING INDEX orchestration_v2_projection_turn_items_thread_run_idx (thread_id=? AND run_id=?)",
        );
        yield* checkRecordPlans(threadId, runCompletedId, runNotifId);

        const timeouts = yield* projectionStore.taskTimeouts;
        yield* timeouts.apply(
          {
            type: "thread.deleted",
            id: EventId.make("event:golden-idx:deleted"),
            threadId: deletedThreadId,
            occurredAt: now,
            payload: yield* projectionStore.getThread(deletedThreadId),
          },
          now,
        );

        const uncovered = [...discovered].filter((name) => !executedHints.has(name)).toSorted();
        assert.deepStrictEqual(
          uncovered,
          [],
          `Production INDEXED BY hints not exercised through real query builders: ${uncovered.join(", ")}`,
        );

        for (const [index, keys] of [
          ["run_attempts_live_idx", "thread_id=?"],
          ["run_attempts_thread_idx", "thread_id=?"],
          ["provider_turns_thread_idx", "thread_id=?"],
          ["turn_items_run_ordinal_idx", "run_id=?"],
          ["provider_turns_live_idx", "thread_id=?"],
          ["provider_turns_node_idx", "node_id=?"],
          ["nodes_root_idx", "node_id=?"],
          ["turn_items_fold_run_idx", "thread_id=? AND run_id=?"],
        ] as const) {
          const name = `orchestration_v2_projection_${index}`;
          const query = preparedIndexedSql.get(name)!;
          const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
          if (
            index === "run_attempts_thread_idx" ||
            index === "provider_turns_thread_idx" ||
            index === "turn_items_run_ordinal_idx"
          ) {
            assert.isFalse(
              plan.some(({ detail }) => detail.includes("TEMP B-TREE")),
              JSON.stringify(plan),
            );
          }
          if (index === "run_attempts_live_idx") {
            assert.isTrue(
              plan.some(({ detail }) =>
                detail.includes("run_attempts_thread_idx (thread_id=? AND run_id=?)"),
              ),
              JSON.stringify(plan),
            );
          }
          assert.isTrue(
            plan.some(
              ({ detail }) => detail.startsWith("SEARCH ") && detail.includes(`${name} (${keys})`),
            ),
            JSON.stringify(plan),
          );
        }
        const windowPlan = yield* sql<{ detail: string }>`
          EXPLAIN QUERY PLAN SELECT turn_item_id, run_id, type, status, node_id, parent_item_id, inline_work_output
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND ordinal >= 1 ORDER BY ordinal, turn_item_id
        `;
        assert.lengthOf(windowPlan, 1);
        assert.include(
          windowPlan[0]!.detail,
          "COVERING INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx",
        );

        // Prove SQLite actively rejects a mismatched partial-index predicate (non-tautological check).
        const mismatchedIndexExit = yield* sql`
          SELECT 1
          FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
          WHERE thread_id = ${threadId} AND type = 'user_message'
        `.pipe(Effect.exit);
        assert.equal(mismatchedIndexExit._tag, "Failure");
      }).pipe(
        Effect.provide(layerSuite),
        Effect.ensuring(Effect.sync(() => prepareSpy.mockRestore())),
      );
    },
  );

  it.effect("uses the outbox, recovery, and event indexes without sorting claim candidates", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const claim = yield* checkPlan(
        outbox.claimNext({ workerId: "planner" }),
        "orchestration_v2_effect_outbox_claim_idx",
      );
      assert.include(claim, "SEARCH candidate");
      assert.notInclude(claim, "TEMP B-TREE");
      yield* checkPlan(outbox.pruneSettled, "orchestration_v2_effect_outbox_prune_settled_idx");
      yield* checkPlan(
        projections.getLimitRecoveryWakeAt(yield* DateTime.now, false),
        "orchestration_v2_projection_threads_limit_recovery_wake_idx",
      );
      yield* checkPlan(
        projections.getRecoveryThreadIds("subagent-results"),
        "orchestration_v2_projection_context_transfers_subagent_result_idx",
      );
      const threadId = ThreadId.make("thread:planner");
      const replayStats = yield* checkPlan(
        events.getAgentReplayStats({
          threadId,
          afterSequence: 7,
          throughSequence: 42,
          maxEvents: 10,
        }),
        "idx_orchestration_events_agent_stream_sequence (stream_id=? AND sequence>? AND sequence<?)",
      );
      assert.notInclude(replayStats, "TEMP B-TREE");
      const threadReplay = yield* checkPlan(
        events.readAgentEvents({ threadId, afterSequence: 7 }).pipe(Stream.runDrain),
        "idx_orchestration_events_agent_stream_sequence (stream_id=? AND sequence>?",
      );
      assert.notInclude(threadReplay, "TEMP B-TREE");
      yield* checkPlan(
        events
          .readAgentEvents({ commandId: CommandId.make("command:planner") })
          .pipe(Stream.runDrain),
        "idx_orch_events_command_id (command_id=?",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          EffectOutbox.layer,
          ProjectionStore.layer,
          OrchestrationEventStore.layer,
        ).pipe(Layer.provideMerge(SqliteTestkit.layerMemoryFreshMigrations)),
      ),
    ),
  );

  it.effect("verifies SQLite >= 3.45, FTS5 trigram boot, and all 17 schema triggers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const versionRows = yield* sql<{ readonly version: string }>`
        SELECT sqlite_version() AS version
      `;
      const version = versionRows[0]?.version ?? "0.0.0";
      const [major = 0, minor = 0] = version.split(".").map(Number);
      assert.isTrue(
        major > 3 || (major === 3 && minor >= 45),
        `Expected SQLite >= 3.45.0 for FTS5 trigrams, got ${version}`,
      );

      const triggerRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name
      `;
      assert.deepStrictEqual(
        triggerRows.map((row) => row.name),
        [...EXPECTED_TRIGGERS].toSorted(),
      );

      const synthesisColumns = yield* sql`
        SELECT name, type, "notnull" FROM pragma_table_info('orchestration_v2_projection_waves')
        WHERE name LIKE 'synthesis_%' ORDER BY name
      `;
      assert.deepStrictEqual(synthesisColumns, [
        { name: "synthesis_skip_reason", type: "TEXT", notnull: 0 },
        { name: "synthesis_start_policy", type: "TEXT", notnull: 0 },
      ]);

      const matchCount = (query: string) =>
        sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH ${query}
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

      // Streaming inserts must be skipped until finalized.
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'msg-1', 'thread-fts', NULL, NULL, 'assistant', 1,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          '{"text":"Hobotnica streaming draft"}'
        )
      `;
      assert.equal(yield* matchCount("obotnic"), 0);

      // Transitioning to streaming = 0 indexes with curly apostrophe folding via UPDATE trigger.
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET streaming = 0,
            payload_json = '{"text":"Hobotnica’s trigram search"}'
        WHERE message_id = 'msg-1'
      `;
      assert.equal(yield* matchCount("obotnic"), 1);
      assert.equal(yield* matchCount(`"Hobotnica's"`), 1);

      // Direct finalized insert fires INSERT trigger.
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'msg-2', 'thread-fts', NULL, NULL, 'user', 0,
          '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z',
          '{"text":"Octopus cockpit","createdBy":"user"}'
        )
      `;
      assert.equal(yield* matchCount("ctopu"), 1);

      // Delete fires DELETE trigger.
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'msg-1'`;
      assert.equal(yield* matchCount("obotnic"), 0);
      assert.equal(yield* matchCount("ctopu"), 1);

      // Exercise all 8 _turn_item_counts + _thread_item_counts triggers.
      const threadCount = (threadId: string) =>
        sql<{ readonly item_count: number }>`
          SELECT item_count FROM orchestration_v2_projection_thread_item_counts
          WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.item_count ?? 0));

      const turnCount = (threadId: string, runKey: string) =>
        sql<{ readonly item_count: number }>`
          SELECT item_count FROM orchestration_v2_projection_turn_item_counts
          WHERE thread_id = ${threadId} AND run_key = ${runKey}
        `.pipe(Effect.map((rows) => rows[0]?.item_count ?? 0));

      const tid = "thread-counts";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES
          ('item-null', ${tid}, NULL, 1, 'user_message', 'completed', '2026-01-01T00:00:00.000Z', '{}'),
          ('item-run-1', ${tid}, 'run-1', 2, 'assistant_message', 'completed', '2026-01-01T00:00:00.000Z', '{}')
      `;
      assert.equal(yield* turnCount(tid, ""), 1);
      assert.equal(yield* turnCount(tid, "run-1"), 1);
      assert.equal(yield* threadCount(tid), 1);

      // Inserting run-1 fires _thread_item_counts_run_insert.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES ('run-1', ${tid}, 1, 'codex', 'completed', '2026-01-01T00:00:00.000Z', '{}')
      `;
      assert.equal(yield* threadCount(tid), 2);

      // Second item on run-1 triggers conflict-update -> _thread_item_counts_count_update.
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES ('item-run-2', ${tid}, 'run-1', 3, 'command_execution', 'completed', '2026-01-01T00:00:00.000Z', '{}')
      `;
      assert.equal(yield* turnCount(tid, "run-1"), 2);
      assert.equal(yield* threadCount(tid), 3);

      // Moving item-run-2 to non-existent run-2 fires _turn_item_counts_update.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET run_id = 'run-2'
        WHERE turn_item_id = 'item-run-2'
      `;
      assert.equal(yield* turnCount(tid, "run-1"), 1);
      assert.equal(yield* turnCount(tid, "run-2"), 1);
      assert.equal(yield* threadCount(tid), 2);

      // Deleting run-1 fires _thread_item_counts_run_delete.
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run-1'`;
      assert.equal(yield* threadCount(tid), 1);

      // Deleting all items fires _turn_item_counts_delete + _thread_item_counts_count_delete.
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${tid}`;
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM orchestration_v2_projection_turn_item_counts WHERE thread_id = ${tid}`,
        [],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM orchestration_v2_projection_thread_item_counts WHERE thread_id = ${tid}`,
        [],
      );
    }).pipe(Effect.provide(SqliteTestkit.layerMemoryFreshMigrations)),
  );

  it.effect(
    "configures INCREMENTAL auto_vacuum, WAL mode, foreign_keys, 64 MiB journal_size_limit, and drops removed 1a tables",
    () => {
      const tempDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "hobotnica-golden-pragma-"),
      );
      const dbPath = NodePath.join(tempDir, "statev2.sqlite");

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const autoVacuum = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
        const journalMode = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
        const foreignKeys = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        const journalSizeLimit = yield* sql<{
          readonly journal_size_limit: number;
        }>`PRAGMA journal_size_limit`;

        assert.equal(autoVacuum[0]?.auto_vacuum, 2);
        assert.equal(journalMode[0]?.journal_mode.toLowerCase(), "wal");
        assert.equal(foreignKeys[0]?.foreign_keys, 1);
        assert.equal(journalSizeLimit[0]?.journal_size_limit, WAL_SIZE_LIMIT_BYTES);

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_schema WHERE type = 'table'
        `;
        const tableNames = new Set(tables.map((row) => row.name));
        for (const dropped of [...DROPPED_1A_TABLES, ...DROPPED_1B_TABLES, ...DROPPED_1C_TABLES]) {
          assert.isFalse(
            tableNames.has(dropped),
            `Expected dropped table '${dropped}' to be absent`,
          );
        }
        assert.deepStrictEqual(
          [...tableNames].filter((name) => name.startsWith("auth_")),
          [],
          "Expected zero auth_* tables in golden schema",
        );
      }).pipe(
        Effect.provide(
          SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
        ),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "runs full fresh-DB lifecycle (project -> thread -> turn -> history -> prune -> expired-cursor reconnect)",
    () => {
      const instanceId = ProviderInstanceId.make("codex");
      const driver = ProviderDriverKind.make("codex");
      const model = "gpt-5.4";
      const modelSelection = { instanceId, model };
      const replyText = "Golden lifecycle reply with Hobotnica verification.";

      const workspaceDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "hobotnica-golden-lifecycle-"),
      );
      const layerDatabase = SqliteTestkit.layerMemoryFreshMigrations;
      const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
        makeLifecycleAdapter({ instanceId, driver, model, replyText }),
      ]);
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        {
          name: "golden-schema-lifecycle",
          runtimePolicyOverride: {
            cwd: workspaceDir,
            approvalPolicy: "never",
            sandboxPolicy: {
              type: "readOnly",
              access: { type: "fullAccess" },
              networkAccess: false,
            },
          },
        },
        layerRegistry,
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerSettings = ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
      });
      const layerThreadManagement = ThreadManagementServiceTestkit.layer.pipe(
        Layer.provideMerge(layerHarness),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
        Layer.provideMerge(layerSettings),
      );
      const layerTest = Layer.mergeAll(
        layerDatabase,
        layerThreadManagement,
        OrchestrationEventStore.layer.pipe(Layer.provide(layerDatabase)),
        ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
      );

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const appEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const projectId = ProjectId.make("project:golden-lifecycle");
        const threadId = ThreadId.make("thread:golden-lifecycle");

        // 1. Create project.
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            scripts_json, created_at, updated_at, deleted_at
          ) VALUES (
            ${projectId}, 'Golden Project', ${workspaceDir},
            ${JSON.stringify(modelSelection)}, '[]', ${nowIso}, ${nowIso}, NULL
          )
        `;

        // 2. Create thread and record an early cursor before turn activity.
        const created = yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:golden:create-thread"),
          threadId,
          projectId,
          title: "Golden lifecycle thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: workspaceDir,
          createdBy: "user",
          creationSource: "web",
        });
        const expiredCursor = created.sequence;

        // 3. Dispatch a user message and run/complete the turn.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:golden:send-message"),
          threadId,
          messageId: MessageId.make("message:golden:user-1"),
          text: "Verify golden schema lifecycle.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* orchestrator.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();

        const completedProjection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(completedProjection.runs.length, 1);
        assert.equal(completedProjection.runs[0]?.status, "completed");

        // 4. Read bounded snapshot window and older history page via cursor.
        const snapshotWindow = yield* orchestrator.getThreadSnapshotWindow(threadId, {
          rowLimit: 2,
        });
        const bounded = buildBoundedThreadProjection({
          projection: snapshotWindow.projection,
          snapshotSequence: snapshotWindow.snapshotSequence,
          policy: { maxItems: 1, maxTurnItems: 1, maxEncodedBytes: 1_048_576 },
        });
        assert.isTrue(bounded.hasMoreHistory);
        assert.isNotNull(bounded.historyCursor);
        assert.isTrue(
          bounded.projection.visibleTurnItems.some(
            ({ item }) => item.type === "assistant_message" && item.text === replyText,
          ),
        );
        const historyPage = yield* orchestrator.getThreadHistoryPage(
          threadId,
          bounded.historyCursor!,
        );
        assert.isTrue(
          historyPage.items.some(
            ({ item }) =>
              item.type === "user_message" && item.text === "Verify golden schema lifecycle.",
          ),
        );

        // 5. Prune event log (pass 1 marks head; advance clock 24h; pass 2 prunes and publishes boundary).
        const firstPrune = yield* maintenance.pruneEventStore();
        assert.equal(firstPrune.deletedEventCount, 0);
        yield* TestClock.adjust("1 day");
        const secondPrune = yield* maintenance.pruneEventStore();
        assert.isAbove(secondPrune.deletedEventCount, 0);

        const prunedThrough = yield* appEvents.prunedThroughSequence;
        assert.isAbove(prunedThrough, expiredCursor);

        // Append one post-prune event so expiredCursor < prunedThrough < highWater.
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:golden:rename"),
          threadId,
          title: "Golden lifecycle thread (updated)",
        });
        const highWater = yield* appEvents.latestAgentSequence(threadId);
        assert.isAbove(highWater, prunedThrough);

        // 6. Reconnect from expiredCursor -> must recover cleanly via full snapshot!
        const recoveredStream = yield* subscribeOrchestrationV2Thread({
          threadId,
          afterSequence: expiredCursor,
          requestCompletionMarker: true,
        });
        const recoveredItems = Array.from(
          yield* recoveredStream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        );
        const firstRecovered = recoveredItems[0];
        assert.isDefined(firstRecovered);
        assert.equal(firstRecovered?.kind, "snapshot");
        if (firstRecovered?.kind === "snapshot") {
          assert.equal(firstRecovered.snapshotSequence, highWater);
          assert.equal(firstRecovered.projection.thread.id, threadId);
          assert.equal(firstRecovered.projection.thread.title, "Golden lifecycle thread (updated)");
          assert.equal(firstRecovered.projection.runs[0]?.status, "completed");
          assert.isTrue(
            firstRecovered.projection.messages.some(
              (m) => m.text === "Verify golden schema lifecycle.",
            ),
          );
          assert.isTrue(
            firstRecovered.projection.visibleTurnItems.some(
              ({ item }) => item.type === "assistant_message" && item.text === replyText,
            ),
          );
        }
        assert.equal(recoveredItems.at(-1)?.kind, "synchronized");

        // 7. Reconnect from current boundary -> replays post-prune event without snapshot fallback.
        const replayStream = yield* subscribeOrchestrationV2Thread({
          threadId,
          afterSequence: prunedThrough,
          requestCompletionMarker: true,
        });
        const replayItems = Array.from(
          yield* replayStream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        );
        assert.isFalse(replayItems.some((item) => item.kind === "snapshot"));
        assert.isTrue(
          replayItems.some(
            (item) => item.kind === "event" && item.event.type === "thread.metadata-updated",
          ),
        );
        assert.equal(replayItems.at(-1)?.kind, "synchronized");
      }).pipe(
        Effect.provide(layerTest),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(workspaceDir, { recursive: true, force: true })),
        ),
      );
    },
  );
});
