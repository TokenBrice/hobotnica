import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2Notification,
  ProjectId,
  ProviderDriverKind,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { makeSubagentChildThread } from "@hobotnica/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { followsCurrentConversation } from "./orchestrator/helpers.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeLayerTest, modelSelection, seedProject } from "./runtimeLayer.testHelpers.testkit.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { markHistoricalSideChat } from "./testkit/HistoricalSideChat.ts";
import { commands, providerThreadFixture, runFixture } from "./testkit/OrchestrationBuilders.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";

// Every test gets its own database: the global role is unique across all of its threads.
const layerTest = makeLayerTest(undefined, undefined, SqliteTestkit.layerMemory);

const projectA = ProjectId.make("project:chief-a");
const projectB = ProjectId.make("project:chief-b");
const one = ThreadId.make("thread:one");
const two = ThreadId.make("thread:two");
const three = ThreadId.make("thread:three");

const createThread = Effect.fn(function* (
  threadId: ThreadId,
  projectId: ProjectId,
  extra: { readonly launchedByThreadId?: ThreadId; readonly worktreePath?: string } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch(
    commands.threadCreate({
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: threadId,
      modelSelection,
      ...extra,
    }),
  );
});

const setChief = Effect.fn(function* (
  threadId: ThreadId,
  scope: OrchestrationV2ChiefOfStaffScope | null,
  suffix = "1",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "thread.chief-of-staff.set",
    commandId: CommandId.make(`chief:${threadId}:${scope}:${suffix}`),
    threadId,
    scope,
  });
});

const settle = Effect.fn(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "thread.settle",
    commandId: CommandId.make(`settle:${threadId}`),
    threadId,
  });
});

const getThread = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThread(threadId),
  );

/** Stores fields no public command sets. */
const patchThread = Effect.fn(function* (
  threadId: ThreadId,
  patch: Partial<OrchestrationV2AppThread>,
) {
  const thread = yield* getThread(threadId);
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`patch:${threadId}:${Object.keys(patch).join()}`),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: thread.updatedAt,
        payload: { ...thread, ...patch },
      },
    ],
  });
});

const eventTypes = (result: Orchestrator.OrchestratorV2DispatchResult) =>
  result.storedEvents.map(({ event }) => [event.type, event.threadId]);

it.effect("sets a project Chief of Staff and replaces it in one commit", () =>
  Effect.gen(function* () {
    yield* createThread(one, projectA);
    yield* createThread(two, projectA);
    yield* createThread(three, projectB);

    assert.deepEqual(eventTypes(yield* setChief(one, "project")), [
      ["thread.chief-of-staff-updated", one],
    ]);
    yield* setChief(three, "project");
    assert.equal((yield* getThread(one)).chiefOfStaffScope, "project");

    yield* TestClock.adjust("1 second");
    const replaced = yield* setChief(two, "project");
    assert.deepEqual(eventTypes(replaced), [
      ["thread.chief-of-staff-updated", one],
      ["thread.chief-of-staff-updated", two],
    ]);
    const demoted = yield* getThread(one);
    assert.notProperty(demoted, "chiefOfStaffScope");
    assert.deepEqual(demoted.updatedAt, yield* DateTime.now);
    assert.equal((yield* getThread(two)).chiefOfStaffScope, "project");
    // Another project keeps its own.
    assert.equal((yield* getThread(three)).chiefOfStaffScope, "project");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replaces the global Chief of Staff across projects and leaves project ones", () =>
  Effect.gen(function* () {
    yield* createThread(one, projectA);
    yield* createThread(two, projectB);
    yield* createThread(three, projectB);
    yield* setChief(one, "global");
    yield* setChief(three, "project");

    assert.deepEqual(eventTypes(yield* setChief(two, "global")), [
      ["thread.chief-of-staff-updated", one],
      ["thread.chief-of-staff-updated", two],
    ]);
    assert.notProperty(yield* getThread(one), "chiefOfStaffScope");
    assert.equal((yield* getThread(two)).chiefOfStaffScope, "global");
    assert.equal((yield* getThread(three)).chiefOfStaffScope, "project");

    // One thread holds one scope, so changing it frees the other.
    yield* setChief(two, "project");
    assert.equal((yield* getThread(two)).chiefOfStaffScope, "project");
    assert.notProperty(yield* getThread(three), "chiefOfStaffScope");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves one holder after concurrent promotions", () =>
  Effect.gen(function* () {
    const threadIds = [one, two, three];
    yield* Effect.forEach(threadIds, (threadId) => createThread(threadId, projectA));
    yield* Effect.forEach(threadIds, (threadId) => setChief(threadId, "project"), {
      concurrency: "unbounded",
    });
    const threads = yield* Effect.forEach(threadIds, getThread);
    assert.lengthOf(
      threads.filter((thread) => thread.chiefOfStaffScope === "project"),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replaces the new project's holder when the target moves before its lock", () =>
  Effect.gen(function* () {
    yield* createThread(one, projectA);
    yield* createThread(two, projectA);
    yield* createThread(three, projectB);
    yield* setChief(two, "project");
    yield* setChief(three, "project");

    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const context = yield* Effect.context<
      EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
    >();
    const withLock = executor.withLock;
    const locked: Array<ThreadId> = [];
    const moveBeforeFirstLock: typeof withLock = (threadId, effect) =>
      Effect.suspend(() => {
        locked.push(threadId);
        const move =
          locked.length === 1
            ? patchThread(one, { projectId: projectB }).pipe(Effect.provide(context), Effect.orDie)
            : Effect.void;
        return Effect.andThen(move, withLock(threadId, effect));
      });
    const spy = vi.spyOn(executor, "withLock").mockImplementation(moveBeforeFirstLock);
    const result = yield* setChief(one, "project").pipe(
      Effect.ensuring(Effect.sync(() => spy.mockRestore())),
    );

    assert.deepEqual(locked, [one, two, one, three]);
    assert.deepEqual(eventTypes(result), [
      ["thread.chief-of-staff-updated", three],
      ["thread.chief-of-staff-updated", one],
    ]);
    assert.equal((yield* getThread(two)).chiefOfStaffScope, "project");
    assert.notProperty(yield* getThread(three), "chiefOfStaffScope");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replaces every holder of a duplicated scope in one commit", () =>
  Effect.gen(function* () {
    for (const threadId of [one, two, three]) {
      yield* createThread(threadId, projectA);
      yield* TestClock.adjust("1 second");
    }
    yield* setChief(one, "project");
    yield* patchThread(two, { chiefOfStaffScope: "project" });

    assert.deepEqual(eventTypes(yield* setChief(three, "project")), [
      ["thread.chief-of-staff-updated", one],
      ["thread.chief-of-staff-updated", two],
      ["thread.chief-of-staff-updated", three],
    ]);
    const store = yield* ProjectionStore.ProjectionStoreV2;
    assert.deepEqual(
      yield* store.listChiefOfStaffThreadIds({ scope: "project", projectId: projectA }),
      [three],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("locks the holders again when a new one appears before its locks", () =>
  Effect.gen(function* () {
    for (const threadId of [one, two, three]) {
      yield* createThread(threadId, projectA);
      yield* TestClock.adjust("1 second");
    }
    yield* setChief(one, "project");

    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const context = yield* Effect.context<
      EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
    >();
    const withLock = executor.withLock;
    const locked: Array<ThreadId> = [];
    const promoteBeforeFirstLock: typeof withLock = (threadId, effect) =>
      Effect.suspend(() => {
        locked.push(threadId);
        const promote =
          locked.length === 1
            ? patchThread(two, { chiefOfStaffScope: "project" }).pipe(
                Effect.provide(context),
                Effect.orDie,
              )
            : Effect.void;
        return Effect.andThen(promote, withLock(threadId, effect));
      });
    const spy = vi.spyOn(executor, "withLock").mockImplementation(promoteBeforeFirstLock);
    const result = yield* setChief(three, "project").pipe(
      Effect.ensuring(Effect.sync(() => spy.mockRestore())),
    );

    assert.deepEqual(locked, [one, three, one, three, two]);
    assert.deepEqual(eventTypes(result), [
      ["thread.chief-of-staff-updated", one],
      ["thread.chief-of-staff-updated", two],
      ["thread.chief-of-staff-updated", three],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replays an accepted command after the role moved on, even to an unreadable thread", () =>
  Effect.gen(function* () {
    yield* createThread(one, projectA);
    yield* createThread(two, projectA);
    const first = yield* setChief(one, "global");
    yield* setChief(two, "global");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_remove(payload_json, '$.lineage')
      WHERE thread_id = ${two}
    `;

    const repeated = yield* setChief(one, "global");
    assert.isTrue(repeated.replayed);
    assert.equal(repeated.sequence, first.sequence);
    assert.deepEqual(eventTypes(repeated), eventTypes(first));
    assert.notProperty(yield* getThread(one), "chiefOfStaffScope");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { change: "replacing it", prepare: setChief(one, "project"), promoted: two },
  { change: "promoting it from settled", prepare: settle(one), promoted: one },
])("keeps a provider binding written before $change commits", ({ prepare, promoted }) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* createThread(one, projectA);
    yield* createThread(two, projectA);
    const now = yield* DateTime.now;
    const providerRun = (ordinal: number) => {
      const providerThread = providerThreadFixture({
        id: ProviderThreadId.make(`provider-thread:${ordinal}`),
        appThreadId: one,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: modelSelection.instanceId,
        firstRunOrdinal: ordinal,
        lastRunOrdinal: ordinal,
        status: "idle",
        createdAt: now,
      });
      const run = runFixture({
        id: RunId.make(`run:${ordinal}`),
        threadId: one,
        ordinal,
        providerThreadId: providerThread.id,
        activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
        userMessageId: MessageId.make(`message:${ordinal}`),
        modelSelection,
        status: "completed",
        queuePosition: null,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
      });
      return { providerThread, run };
    };
    const older = providerRun(1);
    const newer = providerRun(2);
    yield* sink.write({
      events: [older, newer].flatMap(({ providerThread, run }) => [
        {
          id: EventId.make(`event:${providerThread.id}`),
          type: "provider-thread.updated" as const,
          threadId: one,
          occurredAt: now,
          payload: providerThread,
        },
        {
          id: EventId.make(`event:${run.id}`),
          type: "run.created" as const,
          threadId: one,
          runId: run.id,
          occurredAt: now,
          payload: run,
        },
      ]),
    });
    yield* prepare;
    assert.equal((yield* getThread(one)).activeProviderThreadId, newer.providerThread.id);

    const rebind = Effect.gen(function* () {
      yield* TestClock.adjust("2 seconds");
      const updatedAt = yield* DateTime.now;
      const { committed } = yield* sink.writeIfProviderThreadOwner({
        providerThreadId: older.providerThread.id,
        runId: older.run.id,
        activeAttemptId: RunAttemptId.make("attempt:1"),
        expectedLastRunOrdinal: 1,
        events: [
          {
            id: EventId.make("event:rebind"),
            type: "provider-thread.updated",
            threadId: one,
            runId: older.run.id,
            occurredAt: updatedAt,
            payload: { ...older.providerThread, updatedAt },
          },
        ],
      });
      assert.isTrue(committed);
    });
    const commitCommand = sink.commitCommand;
    const spy = vi
      .spyOn(sink, "commitCommand")
      .mockImplementation((input) => Effect.andThen(Effect.orDie(rebind), commitCommand(input)));
    const { storedEvents } = yield* setChief(promoted, "project", "race").pipe(
      Effect.ensuring(Effect.sync(() => spy.mockRestore())),
    );

    const latest = {
      activeProviderThreadId: older.providerThread.id,
      updatedAt: yield* DateTime.now,
    };
    const thread = yield* getThread(one);
    assert.deepInclude(thread, latest);
    assert.equal(thread.chiefOfStaffScope, promoted === one ? "project" : undefined);
    if (promoted === one) {
      assert.deepInclude(thread, { settledOverride: "active", settledAt: null });
    }
    for (const { event } of storedEvents) {
      if (event.threadId === one) assert.deepInclude(event.payload, latest);
    }
    const replay = yield* ProjectionReplay.ProjectionReplay;
    assert.isTrue((yield* replay.verify).valid);
    assert.isTrue((yield* replay.rebuild).valid);
    assert.deepEqual(yield* getThread(one), thread);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("un-settles a settled thread it promotes", () =>
  Effect.gen(function* () {
    yield* createThread(one, projectA);
    yield* settle(one);
    yield* TestClock.adjust("1 minute");

    assert.deepEqual(eventTypes(yield* setChief(one, "project")), [
      ["thread.unsettled", one],
      ["thread.chief-of-staff-updated", one],
    ]);
    const now = yield* DateTime.now;
    assert.deepInclude(yield* getThread(one), {
      chiefOfStaffScope: "project",
      settledOverride: "active",
      settledAt: null,
      unsettledAt: now,
      updatedAt: now,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("clears the role, and repeats of either command still commit", () =>
  Effect.gen(function* () {
    yield* createThread(one, projectA);
    yield* setChief(one, "project");
    const before = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(one);
    const { updatedAt } = before.thread;
    yield* TestClock.adjust("1 second");
    const repeat = yield* setChief(one, "project", "repeat");
    assert.deepEqual(eventTypes(repeat), [["thread.chief-of-staff-updated", one]]);
    // A live reducer keeps the same activity time as a reload.
    const reduced = ProjectionStore.applyToProjection(before, repeat.storedEvents[0]!.event);
    assert.deepEqual(reduced.updatedAt, updatedAt);
    const repeated = yield* getThread(one);
    assert.equal(repeated.chiefOfStaffScope, "project");
    assert.deepEqual(repeated.updatedAt, updatedAt);

    for (const suffix of ["1", "repeat"]) {
      assert.deepEqual(eventTypes(yield* setChief(one, null, suffix)), [
        ["thread.chief-of-staff-updated", one],
      ]);
      assert.notProperty(yield* getThread(one), "chiefOfStaffScope");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses threads that cannot hold the role and keeps the current holder", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(one, projectA);
    yield* setChief(one, "project");

    const make = (name: string) => {
      const threadId = ThreadId.make(`thread:${name}`);
      return createThread(threadId, projectA).pipe(Effect.as(threadId));
    };
    const subagent = yield* make("subagent");
    yield* patchThread(subagent, {
      lineage: { parentThreadId: one, relationshipToParent: "subagent", rootThreadId: one },
    });
    const remote = ThreadId.make("thread:remote");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create:remote"),
        threadId: remote,
        projectId: projectA,
        title: "Remote",
        modelSelection,
        linkOrigin: { sessionId: "remote-session", label: "Remote" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:remote"),
          threadId: ThreadId.make("thread:elsewhere"),
          title: "Elsewhere",
        },
      }),
    );
    const sideChat = yield* make("side-chat");
    yield* markHistoricalSideChat(sideChat, one);
    const step = yield* make("workflow-step");
    yield* patchThread(step, {
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: step,
        workflowStep: true,
      },
    });
    const archived = yield* make("archived");
    yield* patchThread(archived, { archivedAt: yield* DateTime.now });
    const deleted = yield* make("deleted");
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete"),
      threadId: deleted,
    });

    for (const [threadId, cause] of [
      [subagent, "is a subagent and cannot be Chief of Staff."],
      [remote, "is a subagent and cannot be Chief of Staff."],
      [sideChat, "is a side chat and cannot be Chief of Staff."],
      [step, "is a workflow step and cannot be Chief of Staff."],
      [archived, "is archived."],
      [deleted, "is deleted."],
      [ThreadId.make("thread:missing"), "does not exist."],
    ] as const) {
      assert.deepInclude(yield* setChief(threadId, "project").pipe(Effect.flip), {
        _tag: "OrchestratorDispatchError",
        reason: "invalid",
        cause: `Thread ${threadId} ${cause}`,
      });
    }
    assert.equal((yield* getThread(one)).chiefOfStaffScope, "project");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lets only the local owner change the role", () =>
  Effect.gen(function* () {
    const dispatched: Array<string> = [];
    const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command.type);
          return { sequence: 1, storedEvents: [] };
        }),
    });
    const send = (scope: OrchestrationV2ChiefOfStaffScope | null, managesProviders: boolean) =>
      ThreadMessageIntake.dispatchCommand(
        {
          type: "thread.chief-of-staff.set",
          commandId: CommandId.make("intake"),
          threadId: one,
          scope,
        },
        { managesProviders, publicOnly: true },
      ).pipe(Effect.provide(layerThreads));

    for (const scope of ["project", "global", null] as const) {
      const refused = yield* send(scope, false).pipe(Effect.flip);
      assert.equal(refused._tag, "EnvironmentAuthorizationError");
    }
    assert.deepEqual(dispatched, []);
    yield* send("project", true);
    assert.deepEqual(dispatched, ["thread.chief-of-staff.set"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a Chief of Staff from settling by itself or being reordered", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(one, projectA);
    yield* setChief(one, "project");
    const autoSettle = Effect.fn(function* (suffix: string) {
      return yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make(`auto-settle:${suffix}`),
        threadId: one,
        snapshotAt: (yield* getThread(one)).updatedAt,
      });
    });

    assert.deepInclude(yield* autoSettle("chief").pipe(Effect.flip), {
      reason: "conflict",
      cause: `Thread ${one} is Chief of Staff and does not settle automatically.`,
    });
    const reorder = yield* orchestrator
      .dispatch({
        type: "thread.active.reorder",
        commandId: CommandId.make("reorder"),
        threadId: one,
        orderKey: "a0",
      })
      .pipe(Effect.flip);
    assert.deepInclude(reorder, {
      reason: "invalid",
      cause: "Pinned Chief of Staff threads cannot be reordered.",
    });

    yield* settle(one);
    assert.deepInclude(yield* getThread(one), {
      settledOverride: "settled",
      chiefOfStaffScope: "project",
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records who launched a thread, and never a role, on create", () =>
  Effect.gen(function* () {
    yield* createThread(one, projectA);
    yield* createThread(two, projectA, { launchedByThreadId: one });
    assert.notProperty(yield* getThread(one), "launchedByThreadId");
    const launched = yield* getThread(two);
    assert.equal(launched.launchedByThreadId, one);
    assert.notProperty(launched, "chiefOfStaffScope");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the role and launch provenance off forks and subagents", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    yield* createThread(one, projectA);
    yield* createThread(two, projectA, { launchedByThreadId: one });
    yield* setChief(two, "project");
    const run = runFixture({
      id: RunId.make("run:source"),
      threadId: two,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      userMessageId: MessageId.make("message:source"),
      status: "completed",
      queuePosition: null,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
    });
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("run:source"),
          type: "run.created",
          threadId: two,
          runId: run.id,
          occurredAt: now,
          payload: run,
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: two,
      targetThreadId: three,
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    const source = yield* getThread(two);
    assert.deepInclude(source, { chiefOfStaffScope: "project", launchedByThreadId: one });

    const child = makeSubagentChildThread({
      parentThread: source,
      childThreadId: ThreadId.make("thread:child"),
      parentNodeId: NodeId.make("node:parent"),
      activeProviderThreadId: null,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      title: "Child",
      now,
      createdBy: "agent",
      creationSource: "provider",
    });
    for (const thread of [yield* getThread(three), child]) {
      assert.notProperty(thread, "chiefOfStaffScope");
      assert.notProperty(thread, "launchedByThreadId");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("drops a project role, but not the global one, when a thread changes project", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const folder = "/tmp/chief-of-staff/folder";
    for (const [projectId, workspaceRoot] of [
      [projectA, "/tmp/chief-of-staff"],
      [projectB, folder],
    ] as const) {
      yield* seedProject({
        projectId,
        title: projectId,
        workspaceRoot,
        defaultModelSelection: null,
        createdAt: "2026-09-07T00:00:00.000Z",
      });
    }
    yield* createThread(one, projectA, { worktreePath: folder });
    yield* createThread(two, projectA, { worktreePath: folder });
    yield* setChief(one, "project");
    yield* setChief(two, "global");
    for (const threadId of [one, two]) {
      yield* orchestrator.dispatch({
        type: "thread.project.adopt-folder",
        commandId: CommandId.make(`adopt:${threadId}`),
        threadId,
        projectId: projectB,
      });
    }

    const moved = yield* getThread(one);
    assert.equal(moved.projectId, projectB);
    assert.notProperty(moved, "chiefOfStaffScope");
    assert.deepInclude(yield* getThread(two), {
      projectId: projectB,
      chiefOfStaffScope: "global",
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("drops the role when its thread is deleted", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(one, projectA);
    yield* setChief(one, "global");
    const { storedEvents } = yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-chief"),
      threadId: one,
    });
    const deleted = storedEvents.find(({ event }) => event.type === "thread.deleted");
    assert.isDefined(deleted);
    assert.notProperty(deleted?.event.payload, "chiefOfStaffScope");
  }).pipe(Effect.provide(layerTest)),
);

it("runs a thread watch wake on the thread's current model", () => {
  const notification: OrchestrationV2Notification = {
    source: {
      kind: "thread_watch",
      watchId: "watch-1",
      targetThreadId: two,
      eventKind: "settled",
    },
    outcome: "completed",
    summary: "Thread settled",
  };
  assert.isTrue(
    followsCurrentConversation({ createdBy: "agent", creationSource: "server", notification }),
  );
});
