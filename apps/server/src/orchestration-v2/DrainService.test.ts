import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ServerDrainError,
  ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as DrainService from "./DrainService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { commands } from "./testkit/OrchestrationBuilders.ts";
import { configTest, makeStubAdapter } from "../testUtils/layers.ts";

const database = SqliteTestkit.layerMemory;
const outbox = EffectOutbox.layer.pipe(Layer.provideMerge(database));
const buildInfo = Effect.succeed({
  commitSha: "a".repeat(40),
  artifactId: "test",
  serviceManaged: true,
});

it.effect("reports live provider work at the deadline and holds until the operator cancels", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:completed-with-command");
    let background = true;
    let restarts = 0;
    let resumes = 0;
    const { service, tick } = yield* DrainService.make({
      liveProviderWork: Effect.sync(() => (background ? [threadId] : [])),
      validateRelease: () => Effect.void,
      restart: () =>
        Effect.sync(() => {
          restarts += 1;
        }),
      resumeQueuedRuns: Effect.sync(() => ++resumes),
      resumeQueuedRun: () => Effect.void,
      buildInfo,
    });
    yield* service.request({ deadlineMs: 5_000 });
    yield* tick();
    yield* TestClock.adjust("5 seconds");
    yield* tick();
    assert.deepInclude(yield* service.snapshot, {
      draining: true,
      reason: "deadline",
      activeCount: 1,
      blockers: [{ threadId, kind: "background_command" }],
    });
    background = false;
    yield* tick();
    assert.equal(restarts, 0);
    assert.isFalse((yield* service.cancel).draining);
    assert.equal(resumes, 1);
  }).pipe(Effect.provide(outbox)),
);

const instanceId = ProviderInstanceId.make("codex");
const adapter = makeStubAdapter("No provider should start in this test");
const layer = Layer.merge(
  outbox,
  ProviderReplayHarness.layerWithRegistry(
    { name: "drain-admission" },
    ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

it.effect("serializes the final drain check with a queued start and a PR-watch wake", () =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:drain-admission");
    const modelSelection = { instanceId, model: "gpt-5.4" };
    yield* engine.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create:drain-admission"),
        threadId,
        projectId: ProjectId.make("project:drain-admission"),
        title: "Drain admission",
        modelSelection,
      }),
    );
    const key = { host: "github.com", repository: "test/repo", number: 7 };
    yield* engine.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("watch:drain"),
      threadId,
      ...key,
      watching: true,
      link: { url: "https://github.com/test/repo/pull/7", source: "agent" },
    });
    const readWatch = Effect.map(
      engine.getThreadShell(threadId),
      (thread) => thread?.pullRequests?.[0]?.watch,
    );
    const watch = yield* readWatch;
    assert.isDefined(watch);
    if (watch === undefined) return;

    const restartEntered = yield* Deferred.make<void>();
    const releaseRestart = yield* Deferred.make<void>();
    const { service, tick } = yield* DrainService.make({
      liveProviderWork: Effect.succeed([]),
      validateRelease: () => Effect.void,
      restart: () =>
        Deferred.succeed(restartEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestart)),
          Effect.andThen(Effect.fail(new ServerDrainError({ message: "fixture refused restart" }))),
        ),
      resumeQueuedRuns: engine.resumeQueuedRuns.pipe(Effect.orDie),
      resumeQueuedRun: engine.resumeQueuedRun,
      buildInfo,
    });
    yield* service.request({});
    for (const text of ["first", "second"]) {
      yield* engine.dispatch(
        commands.messageDispatch({
          threadId,
          text,
          modelSelection,
          commandId: CommandId.make(`command:${text}`),
          messageId: MessageId.make(`message:${text}`),
        }),
      );
    }
    const projection = yield* engine.getThreadRecords(threadId, ["runs", "messages"]);
    assert.deepEqual(
      projection.messages.map((message) => message.text),
      ["first", "second"],
    );
    assert.deepEqual(
      projection.runs.map((run) => [run.status, run.queueHeld, run.drainHeld]),
      [
        ["queued", true, true],
        ["queued", true, true],
      ],
    );
    assert.isTrue(Option.isNone(yield* workerOutbox.claimNext({ workerId: "before-cancel" })));
    const checking = yield* tick().pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(restartEntered);
    const woke = yield* engine
      .dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("watch:wake-racing-drain"),
        threadId,
        ...key,
        startedAt: watch.startedAt,
        watch: null,
        wake: {
          messageId: MessageId.make("message:watch"),
          text: "PR updated",
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
        },
      })
      .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
    const start = yield* engine
      .dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("start:racing-drain"),
        threadId,
        runId: projection.runs[0]!.id,
      })
      .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
    assert.isUndefined(woke.pollUnsafe());
    assert.isUndefined(start.pollUnsafe());
    yield* Deferred.succeed(releaseRestart, undefined);
    yield* Fiber.join(checking);
    assert.equal((yield* Fiber.join(woke))._tag, "OrchestratorDispatchError");
    assert.equal((yield* Fiber.join(start))._tag, "OrchestratorDispatchError");
    assert.deepEqual(yield* readWatch, watch);
    assert.isFalse((yield* service.cancel).draining);
    const claim = Option.getOrThrow(yield* workerOutbox.claimNext({ workerId: "after-cancel" }));
    assert.deepEqual(claim.request, { type: "provider-turn.start", runId: projection.runs[0]!.id });
  }).pipe(Effect.provide(layer)),
);

it.effect("cannot restart when its last blocker finishes at the deadline", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:deadline");
    let blockers = [threadId];
    let restarts = 0;
    const { service, tick } = yield* DrainService.make({
      liveProviderWork: Effect.sync(() => blockers),
      validateRelease: () => Effect.void,
      resumeQueuedRuns: Effect.void,
      resumeQueuedRun: () => Effect.void,
      restart: () =>
        Effect.sync(() => {
          restarts++;
        }).pipe(Effect.andThen(new ServerDrainError({ message: "unexpected restart" }))),
      buildInfo,
    });
    yield* service.request({ deadlineMs: 500 });
    yield* tick();
    yield* TestClock.adjust("500 millis");
    blockers = [];
    yield* tick();
    assert.deepInclude(yield* service.snapshot, {
      draining: true,
      blockers: [],
      reason: "deadline",
    });
    assert.equal(restarts, 0);
    assert.isFalse((yield* service.cancel).draining);
  }).pipe(Effect.provide(outbox)),
);

const insertThread = (
  threadId: ThreadId,
  removed: { readonly deletedAt?: string; readonly archivedAt?: string } = {},
) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, created_at, updated_at, deleted_at, archived_at, payload_json)
      VALUES (${threadId}, 'project', ${threadId}, '2026-01-01', '2026-01-01',
              ${removed.deletedAt ?? null}, ${removed.archivedAt ?? null}, '{}')
    `,
  );

const insertRun = (threadId: ThreadId, status: string, payload = "{}") =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${`run:${threadId}`}, ${threadId}, 1, 'codex', 'codex', ${status}, '2026-01-01', ${payload})
    `,
  );

const insertSecretRequest = (threadId: ThreadId, payload = '{"secretStatus":"pending"}') =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${`secret:${threadId}`}, ${threadId}, ${`run:${threadId}`}, 1, 'secret_request',
              'waiting', '2026-01-01T00:00:00Z', ${payload})
    `,
  );

const makeIdleDrain = (options: Partial<Parameters<typeof DrainService.make>[0]> = {}) =>
  DrainService.make({
    liveProviderWork: Effect.succeed([]),
    validateRelease: () => Effect.void,
    restart: () => Effect.void,
    resumeQueuedRuns: Effect.void,
    resumeQueuedRun: () => Effect.void,
    buildInfo,
    ...options,
  });

it.effect("reports secret cards and finalization separately while allowing finalization", () =>
  Effect.gen(function* () {
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:finishing");
    const { service } = yield* DrainService.make({
      liveProviderWork: Effect.succeed([]),
      validateRelease: () => Effect.void,
      restart: () => Effect.die("Cannot restart with pending work"),
      resumeQueuedRuns: Effect.void,
      resumeQueuedRun: () => Effect.void,
      buildInfo,
    });
    yield* insertThread(threadId);
    yield* insertRun(threadId, "waiting");
    yield* insertSecretRequest(threadId);
    yield* workerOutbox.enqueue([
      {
        id: "finalize",
        commandId: CommandId.make("command:finalize"),
        threadId,
        request: {
          type: "run.finalize",
          runId: RunId.make("run:finishing"),
          scopeId: CheckpointScopeId.make("scope:finishing"),
        },
      },
    ]);
    assert.deepInclude(yield* service.request({}), {
      activeCount: 1,
      blockers: [
        { threadId, kind: "active_run" },
        { threadId, kind: "pending_request" },
      ],
    });
    assert.equal(
      Option.getOrThrow(yield* workerOutbox.claimNext({ workerId: "finalizer" })).id,
      "finalize",
    );
    assert.equal((yield* service.snapshot).blockers.length, 2);
  }).pipe(Effect.provide(outbox)),
);

it.effect("does not hold a drain open for a delegated start still awaiting admission", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const { service } = yield* DrainService.make({
      liveProviderWork: Effect.succeed([]),
      validateRelease: () => Effect.void,
      restart: () => Effect.void,
      resumeQueuedRuns: Effect.void,
      resumeQueuedRun: () => Effect.void,
      buildInfo,
    });
    const run = (name: string, status: string) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:${name}`);
        const runId = RunId.make(`run:${name}`);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
          VALUES (${runId}, ${threadId}, 1, 'pooled', 'pooled', ${status}, '2026-01-01',
            '{"delegatedAdmissionLimit":1}')
        `;
        return { threadId, runId };
      });
    const admitted = yield* run("admitted", "running");
    const queued = yield* run("queued", "starting");
    // An ordinary start carries no admission limit and still holds the drain open.
    const ordinary = {
      threadId: ThreadId.make("thread:ordinary"),
      runId: RunId.make("run:ordinary"),
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${ordinary.runId}, ${ordinary.threadId}, 1, 'codex', 'codex', 'starting', '2026-01-01', '{}')
    `;
    yield* workerOutbox.enqueue([
      {
        id: "start-queued",
        commandId: CommandId.make("command:start-queued"),
        threadId: queued.threadId,
        request: { type: "provider-turn.start", runId: queued.runId },
      },
      {
        id: "start-ordinary",
        commandId: CommandId.make("command:start-ordinary"),
        threadId: ordinary.threadId,
        request: { type: "provider-turn.start", runId: ordinary.runId },
      },
    ]);
    assert.deepInclude(yield* service.request({}), {
      activeCount: 2,
      blockers: [
        { threadId: admitted.threadId, kind: "active_run" },
        { threadId: ordinary.threadId, kind: "active_run" },
      ],
    });
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'
      WHERE run_id IN (${admitted.runId}, ${ordinary.runId})`;
    // The freed slot admits nothing during the drain; the queued start waits for the restart.
    const claimed = yield* workerOutbox.claimNext({ workerId: "drain" });
    assert.notEqual(Option.getOrUndefined(claimed)?.id, "start-queued");
    assert.deepInclude(yield* service.snapshot, { activeCount: 0, blockers: [] });
  }).pipe(Effect.provide(outbox)),
);

it.effect("drains past quarantined unclaimed starts but not past live work", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const live: Array<ThreadId> = [];
    let restarts = 0;
    const { service, tick } = yield* makeIdleDrain({
      liveProviderWork: Effect.succeed(live),
      restart: () =>
        Effect.sync(() => {
          restarts++;
        }).pipe(Effect.andThen(new ServerDrainError({ message: "fixture refused restart" }))),
    });
    const start = Effect.fnUntraced(function* (name: string, payload: string) {
      const threadId = ThreadId.make(`thread:${name}`);
      yield* insertRun(threadId, "starting", payload);
      yield* workerOutbox.enqueue([
        {
          id: `start-${name}`,
          commandId: CommandId.make(`command:${name}`),
          threadId,
          request: { type: "provider-turn.start", runId: RunId.make(`run:${threadId}`) },
        },
      ]);
      return threadId;
    });
    const ordinary = yield* start("ordinary", "{}");
    const quota = yield* start("quota", '{"usageLimitContinuationOfRunId":"run:limited"}');
    const delegated = yield* start("delegated", '{"delegatedAdmissionLimit":1}');
    // Claimed before the crash: its provider may have received the turn.
    const claimed = yield* start("claimed", "{}");
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', attempt_count = 1
      WHERE effect_id = 'start-claimed'`;
    const starting = [ordinary, quota, delegated];
    assert.deepEqual(
      yield* workerOutbox.reconcileAfterProcessLoss({
        quarantinedThreadIds: [...starting, claimed],
      }),
      { cancelled: 0, requeued: 0 },
    );
    // A start this process enqueued is live work, even though nothing has claimed it yet.
    const control = yield* start("control", "{}");

    assert.deepEqual((yield* service.request({})).blockers, [
      { threadId: claimed, kind: "active_run" },
      { threadId: claimed, kind: "leased_start" },
      { threadId: control, kind: "active_run" },
    ]);
    // The quarantine covers the start only, not other work on its thread.
    live.push(ordinary);
    yield* workerOutbox.enqueue([
      {
        id: "finalize-quota",
        commandId: CommandId.make("command:finalize-quota"),
        threadId: quota,
        request: {
          type: "run.finalize",
          runId: RunId.make("run:quota-earlier"),
          scopeId: CheckpointScopeId.make("scope:quota-earlier"),
        },
      },
    ]);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'
      WHERE thread_id IN (${claimed}, ${control})`;
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'cancelled'
      WHERE effect_id IN ('start-claimed', 'start-control')`;
    assert.deepEqual((yield* service.snapshot).blockers, [
      { threadId: quota, kind: "active_run" },
      { threadId: ordinary, kind: "background_command" },
    ]);
    yield* tick();
    assert.equal(restarts, 0);

    live.length = 0;
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
      WHERE effect_id = 'finalize-quota'`;
    yield* tick();
    assert.equal(restarts, 1);
    const read = (name: string) => Effect.map(workerOutbox.get(name), Option.getOrThrow);
    for (const name of ["start-ordinary", "start-quota", "start-delegated"])
      assert.deepInclude(yield* read(name), { status: "pending", attemptCount: 0 }, name);

    // A restart that can read the threads keeps the held starts, which count as live work again.
    assert.equal((yield* workerOutbox.reconcileAfterProcessLoss()).cancelled, 1);
    assert.equal((yield* read("start-ordinary")).status, "cancelled");
    for (const name of ["start-quota", "start-delegated"])
      assert.deepInclude(yield* read(name), { status: "pending", attemptCount: 0 }, name);
    assert.deepEqual((yield* service.snapshot).blockers, [
      { threadId: ordinary, kind: "active_run" },
      { threadId: quota, kind: "active_run" },
    ]);
  }).pipe(Effect.provide(outbox)),
);

it.effect("holds a fresh agent delegation until managed restart clears the drain", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* Orchestrator.OrchestratorV2;
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const parentThreadId = ThreadId.make("thread:draining-parent");
    const modelSelection = { instanceId, model: "gpt-5.4" };
    yield* engine.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create:draining-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:draining-parent"),
        title: "Parent",
        modelSelection,
      }),
    );
    yield* engine.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("start:draining-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:draining-parent"),
        text: "Delegate a task",
      }),
    );
    const parent = (yield* engine.getThreadProjection(parentThreadId)).runs[0]!;
    yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
    const commandId = CommandId.make("delegate:draining-parent");
    yield* engine.dispatch({
      type: "delegated_task.request",
      commandId,
      parentThreadId,
      parentRunId: parent.id,
      parentNodeId: parent.rootNodeId!,
      modelSelection,
      task: "Review changes",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const childId = (yield* engine.getThreadProjection(parentThreadId)).subagents[0]!
      .childThreadId!;
    const child = (yield* engine.getThreadProjection(childId)).runs[0]!;
    assert.deepInclude(child, { status: "queued", queueHeld: true, drainHeld: true });
    assert.deepEqual(yield* workerOutbox.listByCommandId(commandId), []);
    yield* engine.resumeQueuedRuns;
    assert.equal((yield* engine.getThreadProjection(childId)).runs[0]!.status, "queued");
    yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;
    yield* engine.resumeQueuedRuns;
    assert.deepInclude((yield* engine.getThreadProjection(childId)).runs[0], {
      id: child.id,
      status: "starting",
      queueHeld: false,
      drainHeld: false,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("reconciles a drain-held run after restart intent was already cleared", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* Orchestrator.OrchestratorV2;
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const { service, reconcileDrainHeld } = yield* DrainService.make({
      liveProviderWork: Effect.succeed([]),
      validateRelease: () => Effect.void,
      restart: () => Effect.void,
      resumeQueuedRuns: engine.resumeQueuedRuns.pipe(Effect.orDie),
      resumeQueuedRun: engine.resumeQueuedRun,
      buildInfo,
    });
    yield* service.request({});
    const held = ThreadId.make("thread:startup-drain-held");
    const ordinary = ThreadId.make("thread:startup-ordinary-held");
    const runs = new Map<ThreadId, RunId>();
    for (const threadId of [held, ordinary]) {
      yield* engine.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project:startup-drain"),
          title: threadId,
          modelSelection: { instanceId, model: "gpt-5.4" },
        }),
      );
      yield* engine.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`submit:${threadId}`),
          threadId,
          messageId: MessageId.make(`message:${threadId}`),
          text: "A held message",
        }),
      );
      const [run] = (yield* engine.getThreadProjection(threadId)).runs;
      assert.deepInclude(run, { status: "queued", queueHeld: true, drainHeld: true });
      runs.set(threadId, run!.id);
    }
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.drainHeld', json('false'))
      WHERE thread_id = ${ordinary}
    `;
    yield* reconcileDrainHeld();
    assert.equal((yield* engine.getThreadProjection(held)).runs[0]?.status, "queued");
    yield* sql`
      UPDATE server_drain_state SET draining = 0, requested_at = NULL, deadline_at = NULL
      WHERE id = 1
    `;
    yield* reconcileDrainHeld();
    yield* reconcileDrainHeld();
    const heldStarts = yield* workerOutbox.listByCommandId(
      CommandId.make(`command:system:start-queued:${runs.get(held)}`),
    );
    const ordinaryStarts = yield* workerOutbox.listByCommandId(
      CommandId.make(`command:system:start-queued:${runs.get(ordinary)}`),
    );
    assert.deepEqual(
      heldStarts.map((effect) => effect.request),
      [{ type: "provider-turn.start", runId: runs.get(held)! }],
    );
    assert.deepEqual(ordinaryStarts, []);
    assert.deepInclude((yield* engine.getThreadProjection(ordinary)).runs[0], {
      status: "queued",
      queueHeld: true,
      drainHeld: false,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("routes drain snapshots to the reader while a writer holds the database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "drain-reader.sqlite");
    const fileOutbox = EffectOutbox.layer.pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { service } = yield* DrainService.make({
        liveProviderWork: Effect.succeed([]),
        resumeQueuedRuns: Effect.void,
        resumeQueuedRun: () => Effect.void,
        validateRelease: () => Effect.void,
        restart: () => Effect.void,
        buildInfo,
      });

      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);

      const snapshotSpans: Array<Tracer.Span> = [];
      const observe: Statement.Transformer = (statement, _sql, _fiber, span) => {
        const [query] = statement.compile();
        if (/server_drain_state|orchestration_v2_projection_runs/.test(query)) {
          snapshotSpans.push(span);
        }
        return Effect.succeed(statement);
      };
      const connectionOf = (span: Tracer.Span) => {
        const direct = span.attributes.get("db.connection");
        if (direct !== undefined) return direct;
        const parent = Option.getOrUndefined(span.parent);
        return parent?._tag === "Span" ? parent.attributes.get("db.connection") : undefined;
      };

      const idleSnapshot = yield* service.snapshot.pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      assert.isFalse(idleSnapshot.draining);
      assert.isAbove(snapshotSpans.length, 0);
      assert.isTrue(snapshotSpans.every((span) => connectionOf(span) === "reader"));

      yield* service.request({});
      snapshotSpans.length = 0;
      const heldDraining = yield* Deferred.make<void>();
      const releaseDraining = yield* Deferred.make<void>();
      const writerDuringDrain = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(heldDraining, undefined)),
            Effect.andThen(Deferred.await(releaseDraining)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(heldDraining);
      const drainingSnapshot = yield* service.snapshot.pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      );
      yield* Deferred.succeed(releaseDraining, undefined);
      yield* Fiber.join(writerDuringDrain);
      assert.isTrue(drainingSnapshot.draining);
      assert.isAtLeast(snapshotSpans.length, 2);
      assert.isTrue(snapshotSpans.every((span) => connectionOf(span) === "reader"));
    }).pipe(Effect.provide(fileOutbox));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("traces a tick only while a drain is requested, and never the staged-release poll", () =>
  Effect.gen(function* () {
    const spans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    const { service, tick } = yield* DrainService.make({
      liveProviderWork: Effect.succeed([]),
      resumeQueuedRuns: Effect.void,
      resumeQueuedRun: () => Effect.void,
      validateRelease: () => Effect.void,
      restart: () => Effect.fail(new ServerDrainError({ message: "fixture refused restart" })),
      buildInfo,
    });
    yield* traced(tick());
    assert.deepEqual(spans, []);
    yield* service.request({});
    yield* traced(tick());
    assert.include(spans, "DrainService.tick");

    const [polledBuildInfo] = yield* DrainService.makeBuildInfo();
    spans.length = 0;
    assert.isFalse((yield* traced(polledBuildInfo)).serviceManaged);
    assert.deepEqual(spans, []);
  }).pipe(
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        outbox,
        NodeServices.layer,
        configTest("drain-idle-spans-").pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  ),
);

it.effect("ignores secret cards left waiting on finished runs and removed threads", () =>
  Effect.gen(function* () {
    const { service } = yield* makeIdleDrain();
    const finished = ThreadId.make("thread:finished-run");
    yield* insertThread(finished);
    yield* insertRun(finished, "completed");
    yield* insertSecretRequest(finished);
    const deleted = ThreadId.make("thread:deleted");
    yield* insertThread(deleted, { deletedAt: "2026-01-02" });
    yield* insertRun(deleted, "waiting");
    yield* insertSecretRequest(deleted);
    const archived = ThreadId.make("thread:archived");
    yield* insertThread(archived, { archivedAt: "2026-01-02" });
    yield* insertRun(archived, "waiting");
    yield* insertSecretRequest(archived);
    const open = ThreadId.make("thread:open");
    yield* insertThread(open);
    yield* insertRun(open, "waiting");
    yield* insertSecretRequest(open);

    const { blockers } = yield* service.request({});
    assert.deepEqual(
      blockers.filter(({ kind }) => kind === "pending_request"),
      [{ threadId: open, kind: "pending_request" }],
    );
  }).pipe(Effect.provide(outbox)),
);

it.effect("drains past unreadable rows and names each one once", () => {
  const warnings: Array<unknown> = [];
  const logger = Logger.make(({ message }) => {
    warnings.push(message);
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let restarts = 0;
    const { service, tick } = yield* makeIdleDrain({
      restart: () =>
        Effect.sync(() => {
          restarts++;
        }).pipe(Effect.andThen(new ServerDrainError({ message: "fixture refused restart" }))),
    });
    const run = ThreadId.make("thread:bad-run");
    yield* insertThread(run);
    yield* insertRun(run, "running", "{not json");
    const request = ThreadId.make("thread:bad-request");
    yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('request:bad', ${request}, 'node:bad', 'command', 'pending', '2026-01-01', '{not json')
    `;
    const effectThread = ThreadId.make("thread:bad-effect");
    yield* insertThread(effectThread);
    yield* insertRun(effectThread, "starting", '{"delegatedAdmissionLimit":1}');
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, status, attempt_count, available_at,
         created_at, updated_at, payload_json)
      VALUES ('effect:bad', 'command:bad', ${effectThread}, 'provider-turn.start', 'pending', 0,
              '2026-01-01', '2026-01-01', '2026-01-01', '{not json')
    `;

    assert.deepInclude(yield* service.request({}), { draining: true, blockers: [] });
    yield* service.snapshot;
    const reported = warnings
      .flatMap((message) => (Array.isArray(message) ? message : [message]))
      .flatMap((part: unknown) =>
        typeof part === "object" && part !== null && "rowId" in part ? [part.rowId] : [],
      );
    assert.deepEqual(reported.toSorted(), ["effect:bad", "request:bad", `run:${run}`]);
    yield* tick();
    assert.equal(restarts, 1);
  }).pipe(Effect.provide(Layer.merge(outbox, Logger.layer([logger]))));
});

it.effect("checks an active drain without scanning the timeline or the run history", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { service } = yield* makeIdleDrain();
    yield* service.request({});
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    yield* service.snapshot.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    const checks = statements.filter(([query]) => query.includes("projection_turn_items"));
    assert.isNotEmpty(checks);
    for (const [query, params] of checks) {
      const plan = (yield* sql.unsafe<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      )).map((row) => row.detail);
      assert.isFalse(
        plan.some((detail) => /^SCAN (item|run|thread)\b/.test(detail)),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(outbox)),
);

it.effect("publishes drain and staged-release changes and reads nothing while idle", () =>
  Effect.gen(function* () {
    let artifactId = "release-1";
    let reads = 0;
    const { service, refresh } = yield* makeIdleDrain({
      buildInfo: Effect.sync(() => {
        reads++;
        return { commitSha: "a".repeat(40), artifactId, serviceManaged: true };
      }),
    });
    const seen: Array<string> = [];
    const collected = yield* service.changes.pipe(
      Stream.map(
        ({ buildInfo: info, drainState }) => `${info.artifactId}:${drainState?.draining ?? "none"}`,
      ),
      Stream.tap((status) => Effect.sync(() => seen.push(status))),
      Stream.take(4),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("0 millis");
    assert.deepEqual(seen, ["release-1:false"]);
    const readsAtRest = reads;
    yield* TestClock.adjust("60 seconds");
    assert.equal(reads, readsAtRest);
    // An unchanged status is not published again.
    yield* refresh;
    yield* service.request({});
    artifactId = "release-2";
    yield* refresh;
    yield* service.cancel;
    yield* Fiber.join(collected);
    assert.deepEqual(seen, [
      "release-1:false",
      "release-1:true",
      "release-2:true",
      "release-2:false",
    ]);
  }).pipe(Effect.provide(outbox)),
);

// Node reports some watch failures as events and throws others, such as an exhausted inotify limit.
it.effect.each([
  { watched: "base directory", failure: "error" },
  { watched: "releases directory", failure: "error" },
  { watched: "releases directory", failure: "defect" },
] as const)(
  "watches for staged releases again after the $watched watch fails with a $failure",
  ({ watched, failure }) => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(Array.isArray(message) ? message[0] : message);
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const releases = path.join(baseDir, "releases");
      const breakWatch = yield* Deferred.make<never, PlatformError.PlatformError>();
      const armed = { "base directory": 0, "releases directory": 0 };
      const watch: FileSystem.FileSystem["watch"] = (target, options) =>
        Stream.unwrap(
          Effect.sync(() => {
            const directory = target === releases ? "releases directory" : "base directory";
            armed[directory] += 1;
            options?.onReady?.();
            return directory === watched && armed[directory] === 1
              ? Stream.fromEffect(Deferred.await(breakWatch))
              : Stream.never;
          }),
        );
      const nextChange = yield* Stream.toPull(
        DrainService.watchReleases.pipe(
          Stream.provideService(FileSystem.FileSystem, { ...fs, watch }),
        ),
      );
      yield* nextChange;
      const rearmed = yield* nextChange.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* failure === "defect"
        ? Deferred.die(breakWatch, new Error("ENOSPC"))
        : Deferred.fail(
            breakWatch,
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: "watch",
              pathOrDescriptor: baseDir,
            }),
          );
      yield* TestClock.adjust("999 millis");
      assert.deepEqual(armed, { "base directory": 1, "releases directory": 1 });
      yield* TestClock.adjust("1 millis");
      // A release staged while nothing watched is reported by the new watch.
      yield* Fiber.join(rearmed);
      assert.deepEqual(armed, { "base directory": 2, "releases directory": 2 });
      assert.deepEqual(warnings, ["Could not watch for staged releases; watching again"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          configTest("drain-rewatch-").pipe(Layer.provideMerge(NodeServices.layer)),
          Logger.layer([logger]),
        ),
      ),
    );
  },
);

it.live("notices the releases directory appearing and a release staged in it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const releases = path.join(baseDir, "releases");
    const nextChange = yield* Stream.toPull(DrainService.watchReleases);
    const appeared = yield* nextChange.pipe(Effect.forkChild({ startImmediately: true }));
    yield* fs.makeDirectory(releases);
    yield* Fiber.join(appeared);
    yield* fs.makeDirectory(path.join(releases, "v2"));
    yield* nextChange;
  }).pipe(
    Effect.scoped,
    Effect.provide(configTest("drain-releases-").pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

// The other drains stub the restart, so only this one runs the live layer's import() of the updater.
it.effect(
  "loads the release updater to restart and reports its failure as the drain reason",
  () => {
    const commandsRun: Array<string> = [];
    const services = Layer.mergeAll(
      Layer.mock(Orchestrator.OrchestratorV2)({ resumeQueuedRuns: Effect.succeed(0) }),
      Layer.mock(RunExecutionService.RunExecutionServiceV2)({
        liveProviderWork: Effect.succeed([]),
      }),
      ServerConfig.layerTest("/nonexistent", "/nonexistent/hobotnica-drain-restart").pipe(
        Layer.provideMerge(
          Layer.merge(
            FileSystem.layerNoop({
              makeDirectory: () => Effect.void,
              watch: (_path, options) => {
                options?.onReady?.();
                return Stream.never;
              },
            }),
            Path.layer,
          ),
        ),
      ),
      Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
        string: () => Effect.succeed(String(process.pid)),
        exitCode: (command) =>
          Effect.sync(() => {
            if (command._tag === "StandardCommand") {
              commandsRun.push([command.command, ...command.args].join(" "));
            }
            return ChildProcessSpawner.ExitCode(1);
          }),
      }),
    );
    return Effect.gen(function* () {
      const service = yield* DrainService.DrainService;
      yield* service.request({});
      yield* TestClock.adjust("500 millis");
      const reason = yield* service.changes.pipe(
        Stream.map(({ drainState }) => drainState?.reason ?? null),
        Stream.filter((current) => current !== null && current !== "restart"),
        Stream.runHead,
      );
      // Only the loaded updater resets the unit, and it stops there when systemd refuses.
      const resetFailed = "systemctl --user reset-failed hobotnica.service";
      assert.deepEqual(reason, Option.some(`${resetFailed} exited with status 1.`));
      assert.deepEqual(commandsRun, [resetFailed]);
    }).pipe(
      Effect.provide(
        DrainService.layer.pipe(Layer.provide(services), Layer.provide(Layer.fresh(outbox))),
      ),
      Effect.provideService(HostProcess.Environment, { HOBOTNICA_SERVICE_MANAGED: "1" }),
    );
  },
);
