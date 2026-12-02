import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  IssueTrackerAccountId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ServerDrainError,
  ThreadId,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as DrainService from "./DrainService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const database = SqlitePersistence.layerMemory;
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
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider should start in this test"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layer = Layer.merge(
  outbox,
  ProviderReplayHarness.layerWithRegistry(
    { name: "drain-admission" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

it.effect("serializes the final drain check with a queued start and a PR-watch wake", () =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:drain-admission");
    const modelSelection = { instanceId, model: "gpt-5.4" };
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:drain-admission"),
      threadId,
      projectId: ProjectId.make("project:drain-admission"),
      title: "Drain admission",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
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
      yield* engine.dispatch({
        type: "message.dispatch",
        threadId,
        text,
        modelSelection,
        commandId: CommandId.make(`command:${text}`),
        messageId: MessageId.make(`message:${text}`),
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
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

it.effect("reports secret cards and finalization separately while allowing finalization", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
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
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('pending-secret', ${threadId}, 1, 'secret_request', 'waiting',
              '2026-01-01T00:00:00Z', '{"secretStatus":"pending"}')
    `;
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

it.effect("holds a fresh agent delegation until managed restart clears the drain", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* Orchestrator.OrchestratorV2;
    const workerOutbox = yield* EffectOutbox.EffectOutboxV2;
    const parentThreadId = ThreadId.make("thread:draining-parent");
    const modelSelection = { instanceId, model: "gpt-5.4" };
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:draining-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:draining-parent"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start:draining-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:draining-parent"),
      text: "Delegate a task",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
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
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:startup-drain"),
        title: threadId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`submit:${threadId}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}`),
        text: "A held message",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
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

it.effect(
  "routes drain snapshots and issue tracker bindings to the reader while a writer holds the database",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "drain-reader.sqlite");
      const fileOutbox = Layer.merge(EffectOutbox.layer, IssueTrackerBindings.layer).pipe(
        Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        const projectId = ProjectId.make("project:reader");
        const accountId = IssueTrackerAccountId.make("reader");
        const tracker = IssueTrackerKind.make("linear");
        const updatedAt = "2026-06-20T12:00:00Z";
        const binding = { tracker, accountId, scope: "team" };
        yield* bindings.addAccount({ tracker, accountId, createdAt: updatedAt });
        yield* bindings.set({ projectId, binding, updatedAt });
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
        assert.deepEqual(yield* bindings.list(), new Map([[projectId, binding]]));
        assert.deepEqual(yield* bindings.list(projectId), new Map([[projectId, binding]]));
        assert.deepEqual(yield* bindings.listAccounts, [{ tracker, accountId }]);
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
