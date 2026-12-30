import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderThread,
  ProviderThreadId,
  ProviderDriverKind,
  ProviderSessionId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  PublicOrchestrationV2Command,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { AgentScope } from "@hobotnica/shared/AgentScope";

import * as ServerSettings from "../serverSettings.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit, type DispatchModes } from "./DispatchModeLimit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { OrchestratorCommandPreviouslyRejectedError } from "./orchestrator/errors.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import {
  commands,
  providerThreadFixture,
  subagentFixture,
} from "./testkit/OrchestrationBuilders.ts";

const decodePublicCommand = Schema.decodeUnknownSync(PublicOrchestrationV2Command);

it("stamps authoritative provenance on public commands after PublicOrchestrationV2Command drops server-only fields", () => {
  const command = decodePublicCommand({
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    // Server-only fields stripped by PublicOrchestrationV2Command before provenance stamping.
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
    importedNativeThread: {
      ref: { driver: "codex", nativeId: "native-forged", strength: "strong" },
    },
  });

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
  expect(stamped).not.toHaveProperty("importedNativeThread");
});

// Delegated waits share reads for as long as the layer lives, so it must outlive the build.
const buildService = <E, R>(
  layer: Layer.Layer<ThreadManagementService.ThreadManagementService, E, R>,
) =>
  Layer.build(layer).pipe(Effect.map(Context.get(ThreadManagementService.ThreadManagementService)));

const layerReceiptsTest = CommandReceiptStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory));

it.effect(
  "reads the projected status without letting a rollback supersede the last visible run",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:historical");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES
      ('run:one', ${threadId}, 1, 'codex', 'completed', '2026-10-01T00:00:00Z', '{}'),
      ('run:two', ${threadId}, 2, 'codex', 'rolled_back', '2026-10-01T00:00:00Z', '{}')`;
      const service = yield* ThreadManagementService.ThreadManagementService;
      const statuses = yield* service.getInactiveThreadStatuses([threadId]);
      expect(statuses.get(threadId)).toBe("completed");
    }).pipe(
      Effect.provide(
        ThreadManagementServiceTestkit.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.unwrap(
              Effect.gen(function* () {
                const projections = yield* ProjectionStore.ProjectionStoreV2;
                return Layer.mock(Orchestrator.OrchestratorV2)({
                  getInactiveThreadStatuses: (ids) =>
                    projections.getInactiveThreadStatuses(ids).pipe(Effect.orDie),
                });
              }),
            ).pipe(Layer.provide(ProjectionStore.layer)),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
          Layer.provideMerge(SqliteTestkit.layerMemory),
        ),
      ),
    ),
);

it.effect("looks up a single runtime request only after checking the project", () => {
  const threadId = ThreadId.make("thread:runtime");
  const requestId = RuntimeRequestId.make("request:runtime");
  const projectId = ProjectId.make("project:runtime");
  const context = { request: undefined, item: undefined, session: undefined, node: undefined };
  let reads = 0;
  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const refused = yield* service
      .getRuntimeResponseContext({ projectId: ProjectId.make("other"), threadId, requestId })
      .pipe(Effect.flip);
    expect(refused._tag).toBe("ThreadManagementThreadNotFoundError");
    expect(reads).toBe(0);
    expect(yield* service.getRuntimeResponseContext({ projectId, threadId, requestId })).toEqual(
      context,
    );
    expect(reads).toBe(1);
  }).pipe(
    Effect.provide(
      ThreadManagementServiceTestkit.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: (_, fields) => {
              expect(fields).toEqual([]);
              return Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
              } as never);
            },
            getRuntimeResponseContext: (thread, request) => {
              expect([thread, request]).toEqual([threadId, requestId]);
              reads++;
              return Effect.succeed(context);
            },
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      ),
    ),
  );
});

const layerDispatchChokepointTest =
  (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) => (dispatched: Array<string>) =>
    ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: ThreadId.make("thread:thread-management:chokepoint"),
                projectId: ProjectId.make("project:thread-management:chokepoint"),
                deletedAt: null,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex_work"),
                  model: "test",
                },
              },
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );

it.effect(
  "the dispatch chokepoint refuses a continuation message.dispatch on a project-disabled instance before reaching the orchestrator",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-disabled");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.dispatch(
          commands.messageDispatch({
            commandId,
            threadId,
            messageId: MessageId.make("message:thread-management:chokepoint-disabled"),
            text: "Background task completed.",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          }),
        ),
      );

      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a replay of an already-accepted command id dispatches despite the instance now being disabled",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-replay");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch(
        commands.messageDispatch({
          commandId,
          threadId,
          messageId: MessageId.make("message:thread-management:chokepoint-replay"),
          text: "Background task completed.",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );

      expect(dispatched).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false, mode: "auto" },
  { label: "fails a steer with no turn to join", running: false, mode: "steer" },
  { label: "still steers a running turn", running: true, mode: "auto" },
  { label: "keeps an explicit steer's intent", running: true, mode: "steer" },
] as const)("sending with a missing worktree $label", ({ running, mode }) => {
  const projectId = ProjectId.make("project:thread-management:worktree-gone");
  const threadId = ThreadId.make("thread:thread-management:worktree-gone");
  const dispatched: Array<string> = [];
  const layerTest = ThreadManagementService.layerWithWorktreeRestore.pipe(
    Layer.provide(SqliteTestkit.layerMemory),
    Layer.provide(
      Layer.succeed(ThreadWorktreeRestore, {
        takeRecreated: () => Effect.undefined,
        restore: () =>
          Effect.fail(
            new WorktreeRecreateError({
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          ),
      }),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: (_, fields, filter) => {
          expect(fields).not.toContain("turnItems");
          if (!running) expect(fields).not.toContain("providerTurns");
          for (const field of fields) {
            if (field === "runs" && filter?.runIds === undefined) {
              expect(filter?.runStatuses).toEqual(["running"]);
            }
            if (field === "providerTurns") {
              expect(filter?.providerTurnAttemptIds).toEqual([
                "attempt:thread-management:worktree-gone",
              ]);
            }
            if (field === "messages") {
              expect(filter?.messageIds).toEqual(["message:thread-management:worktree-gone"]);
            }
          }
          return Effect.succeed({
            thread: {
              id: threadId,
              projectId,
              deletedAt: null,
              archivedAt: null,
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            },
            runs: running
              ? [
                  {
                    id: RunId.make("run:thread-management:worktree-gone"),
                    status: "running",
                    activeAttemptId: "attempt:thread-management:worktree-gone",
                  },
                ]
              : [],
            providerTurns: running
              ? [
                  {
                    runAttemptId: "attempt:thread-management:worktree-gone",
                    status: "running",
                  },
                ]
              : [],
            messages: [],
            turnItems: [],
          } as unknown as OrchestrationV2ThreadProjection);
        },
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.type);
            expect(command).toMatchObject({ deliveryIntent: mode });
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(layerReceiptsTest),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make("command:thread-management:worktree-gone"),
        messageId: MessageId.make("message:thread-management:worktree-gone"),
        text: "Reply with ok.",
        attachments: [],
        mode,
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    // The mock records no message, so a dispatched send ends in the projection read.
    expect(error._tag).toBe(
      running
        ? "ThreadManagementDurableRunProjectionError"
        : "ThreadManagementWorktreeRestoreError",
    );
    expect(dispatched).toEqual(running ? ["message.dispatch"] : []);
    if (!running) {
      const missing = yield* threads
        .interruptThread({
          projectId,
          threadId,
          commandId: CommandId.make("command:thread-management:interrupt"),
          runId: RunId.make("run:thread-management:missing"),
        })
        .pipe(Effect.flip);
      expect(missing._tag).toBe("ThreadManagementRunNotFoundError");
    }
  }).pipe(Effect.provide(layerTest));
});

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-restart");
    const threadId = ThreadId.make("thread:thread-management:wait-restart");
    const runId = RunId.make("run:thread-management:wait-restart");
    const continuationId = RunId.make("run:thread-management:wait-restart:2");
    const reads: unknown[] = [];
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let runs: Array<{
      id: RunId;
      status: OrchestrationV2Run["status"];
      restartContinuationOfRunId?: RunId;
    }> = [{ id: runId, status: "cancelled" }];
    let pending = true;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
          awaitRestartContinuation: () => Effect.never,
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: (_id, _fields, filter) =>
            Effect.sync(() => {
              reads.push(filter);
              return {
                thread: { id: threadId, projectId, deletedAt: null },
                runs,
              } as unknown as OrchestrationV2ThreadProjection;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const continuation = { id: continuationId, restartContinuationOfRunId: runId };
    runs = [...runs, { ...continuation, status: "running" }];
    pending = false;
    yield* Queue.offer(
      events,
      stored(1, { type: "run.updated", payload: { ...continuation, status: "running" } }),
    );
    runs = [runs[0]!, { ...continuation, status: "completed" }];
    yield* Queue.offer(
      events,
      stored(2, { type: "run.updated", payload: { ...continuation, status: "completed" } }),
    );
    const result = yield* Fiber.join(fiber);

    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const filter of reads) {
      expect(filter).toEqual({ runIds: [runId], includeRestartContinuations: true });
    }
    expect(result).toMatchObject({
      timedOut: false,
      run: { id: continuationId, status: "completed" },
    });
  }),
);

it.effect.each(["task", "wave before its first seat"] as const)(
  "waitForThread waits past an ended run for a %s",
  (work) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-delegated");
      const threadId = ThreadId.make("thread:thread-management:wait-delegated");
      const runId = RunId.make("run:thread-management:wait-delegated");
      const wakeRunId = RunId.make("run:thread-management:wait-delegated:wake");
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
      const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
        ({
          id,
          ordinal,
          status,
          startedAt: at(end - 1),
          completedAt: status === "running" ? null : at(end),
        }) as unknown as OrchestrationV2Run;
      // The run ended, but a task it delegated still runs and will wake the thread.
      let runs = [run(runId, 1, "completed", 1)];
      const wave = work !== "task";
      let outstandingWave = wave;
      let subagents = wave ? [] : [{ status: "running" }];
      const eventType = wave ? "wave.settled" : "subagent.updated";
      const stored = (sequence: number, event: object) =>
        ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
      const layerTest = ThreadManagementServiceTestkit.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            delegatedTaskResultPending: () => Effect.sync(() => outstandingWave),
            streamStoredEventsFrom: (input) =>
              input?.eventType === eventType
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                    messages: [],
                    subagents,
                    providerThreads: [],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      // Without the option, the ended run is the answer, as before.
      expect(
        yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
      ).toMatchObject({ timedOut: false, run: { id: runId } });
      expect(
        yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
      ).not.toHaveProperty("resultRun");

      const fiber = yield* service
        .waitForThread({
          projectId,
          threadId,
          runId,
          timeoutMs: 60 * 60 * 1_000,
          untilDelegatedWorkSettled: true,
        })
        .pipe(Effect.forkChild);
      // A wait that returns early fails below instead of hanging here.
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
      // The task finishes; its delivery wakes the thread, whose next run answers.
      outstandingWave = false;
      subagents = wave ? [] : [{ status: "completed" }];
      runs = [...runs, run(wakeRunId, 2, "completed", 3)];
      yield* Queue.offer(events, stored(1, { type: eventType, payload: {} }));
      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject({
        timedOut: false,
        run: { id: runId, status: "completed" },
        resultRun: { id: wakeRunId, status: "completed" },
      });
    }),
);

it.effect(
  "a turn that ended without its result is waited past, and a later turn answers for it",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:owed");
      const threadId = ThreadId.make("thread:thread-management:owed");
      const runId = RunId.make("run:thread-management:owed");
      const wakeRunId = RunId.make("run:thread-management:owed:wake");
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const outputSchema = { type: "object", required: ["head"] };
      const run = (id: RunId, ordinal: number, fields: object) =>
        ({ id, ordinal, ...fields }) as unknown as OrchestrationV2Run;
      // The agent ended its turn to wait for something, without the result it was asked for.
      let runs = [run(runId, 1, { status: "completed", outputSchema })];
      const submitted: Array<unknown> = [];
      const stored = (sequence: number, event: object) =>
        ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
      const layerTest = ThreadManagementServiceTestkit.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.output-submitted"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                    turnItems: [],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                submitted.push(command);
                return { sequence: 1 } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const wait = { projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 };
      // Without the option the ended turn is the answer, as before.
      expect(yield* service.waitForThread(wait)).toMatchObject({ timedOut: false });
      // A turn asked for nothing owes nothing, so the option does not hold it.
      const plainRunId = RunId.make("run:thread-management:owed:plain");
      runs = [run(plainRunId, 0, { status: "completed" }), ...runs];
      expect(
        yield* Effect.raceFirst(
          service.waitForThread({ ...wait, runId: plainRunId, untilOutput: true }),
          Effect.as(Deferred.await(subscribed), "waited for a result"),
        ),
      ).toMatchObject({ timedOut: false, run: { id: plainRunId } });
      runs = runs.slice(1);

      const fiber = yield* service
        .waitForThread({ ...wait, untilOutput: true })
        .pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
      // Something wakes the thread. The turn it starts was asked for nothing, and submits anyway.
      // A request queued behind it asks for a result of its own, and is not the one owed.
      const queuedRunId = RunId.make("run:thread-management:owed:queued");
      runs = [
        ...runs,
        run(wakeRunId, 2, { status: "running" }),
        run(queuedRunId, 3, { status: "queued", outputSchema }),
      ];
      const accepted = yield* service.submitRunOutput({
        threadId,
        commandId: CommandId.make("command:thread-management:owed"),
        json: '{"head":"abc"}',
      });
      expect(accepted.runId).toBe(runId);
      expect(submitted).toMatchObject([
        { type: "run.output.submit", runId, value: { head: "abc" } },
      ]);
      const output = { value: { head: "abc" }, submittedAt: "2026-01-01T00:00:00.000Z" };
      runs = [run(runId, 1, { status: "completed", outputSchema, output }), runs[1]!, runs[2]!];
      yield* Queue.offer(events, stored(1, { type: "run.output-submitted", payload: {} }));
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        run: { id: runId, output },
      });

      // The result is given once: a later plain turn has nothing to submit to.
      const again = yield* service
        .submitRunOutput({
          threadId,
          commandId: CommandId.make("command:thread-management:owed:again"),
          json: '{"head":"def"}',
        })
        .pipe(Effect.flip);
      expect(again.message).toContain("not asked for a result");
      for (const change of [{ freshContext: true }, { outputSchema }]) {
        runs = [
          run(runId, 1, { status: "completed", outputSchema }),
          run(wakeRunId, 2, { status: "running", ...change }),
        ];
        expect(yield* service.waitForThread({ ...wait, untilOutput: true })).toMatchObject({
          timedOut: false,
          run: { id: runId },
        });
      }
    }),
);

it.effect("only the active task-owned run takes delegated output and enforces its byte cap", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:task-output");
    const runId = RunId.make("run:task-output");
    const laterId = RunId.make("run:later");
    const delegatedTaskId = NodeId.make("node:task-output");
    const owned = { id: runId, ordinal: 1, delegatedTaskId, outputSchema: { type: "string" } };
    const later = { id: laterId, ordinal: 2, status: "running" };
    let runs = [{ ...owned, status: "completed" }, later] as ReadonlyArray<object>;
    const submitted: Array<unknown> = [];
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        ThreadManagementServiceTestkit.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: () =>
                Effect.sync(() => ({ runs }) as unknown as OrchestrationV2ThreadProjection),
              dispatch: (command) =>
                Effect.sync(() => {
                  submitted.push(command);
                  return { sequence: 1 } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        ),
      ),
    );
    const submit = (key: string, json: string) =>
      service.submitRunOutput({ threadId, commandId: CommandId.make(key), json });
    expect((yield* submit("unrelated", '"new turn"').pipe(Effect.flip)).message).toContain(
      "not asked",
    );
    runs = [{ ...owned, status: "running" }];
    const oversized = JSON.stringify("é".repeat(8_000));
    expect((yield* submit("oversized", oversized).pipe(Effect.flip)).message).toContain("16000");
    const fits = "é".repeat(7_999);
    expect(yield* submit("fits", `  ${JSON.stringify(fits)}  `)).toEqual({ runId });
    runs = [{ ...later, outputSchema: owned.outputSchema }];
    expect(yield* submit("plain-large", oversized)).toEqual({ runId: laterId });
    expect(submitted).toMatchObject([
      { type: "run.output.submit", runId, value: fits },
      { type: "run.output.submit", runId: laterId },
    ]);
  }),
);

it.effect("hydrates structured output from the parent task on getTurnItem", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:structured-detail");
    const itemId = TurnItemId.make("item:structured-detail");
    const subagentId = NodeId.make("node:structured-detail");
    const structuredResult = {
      status: "accepted",
      sourceRunId: RunId.make("run:structured-detail"),
      value: null,
    } as const;
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        ThreadManagementServiceTestkit.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getTurnItem: () =>
                Effect.succeed({
                  id: itemId,
                  type: "subagent",
                  origin: "app_owned",
                  subagentId,
                  prompt: "",
                  result: null,
                } as never),
              getThreadRecords: (id, fields, filter) => {
                expect(id).toBe(threadId);
                expect(fields).toEqual(["subagents"]);
                expect(filter?.subagentIds).toEqual([subagentId]);
                return Effect.succeed({
                  subagents: [{ id: subagentId, structuredResult }],
                } as never);
              },
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        ),
      ),
    );
    expect(yield* service.getTurnItem({ threadId, itemId })).toMatchObject({
      item: { id: itemId },
      structuredResult,
    });
  }),
);

it.effect("waitForThread settles delegated work on a thread rolled back past its only run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-rolled-back");
    const threadId = ThreadId.make("thread:thread-management:wait-rolled-back");
    const runId = RunId.make("run:thread-management:wait-rolled-back");
    const rolledBack = {
      id: runId,
      ordinal: 1,
      status: "rolled_back",
      startedAt: DateTime.makeUnsafe(0),
      completedAt: DateTime.makeUnsafe(1_000),
    } as unknown as OrchestrationV2Run;
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: (_id, _fields, filter) => {
            expect(filter?.runIds).toBeUndefined();
            return Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [rolledBack],
              messages: [],
              subagents: [],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection);
          },
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    expect(yield* service.waitForThread({ projectId, threadId, timeoutMs: 60_000 })).toMatchObject({
      timedOut: false,
      run: { id: runId },
    });
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // Nothing will ever run there again, so a wait still open runs out here.
    yield* TestClock.adjust(Duration.millis(60_000));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "rolled_back" },
      resultRun: { id: runId, status: "rolled_back" },
    });
  }),
);

it.effect("waitForThread waits for output only from a run that was asked for one", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-output");
    const threadId = ThreadId.make("thread:thread-management:wait-output");
    const askedRunId = RunId.make("run:thread-management:wait-output:asked");
    const plainRunId = RunId.make("run:thread-management:wait-output:plain");
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: (_id, _fields, filter) => {
            expect(filter?.runIds).toBeUndefined();
            return Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [
                { id: askedRunId, status: "completed", outputSchema: { type: "object" } },
                { id: plainRunId, status: "completed" },
              ],
            } as unknown as OrchestrationV2ThreadProjection);
          },
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = (runId: RunId) =>
      service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60_000, untilOutput: true })
        .pipe(Effect.forkChild);
    const asked = yield* wait(askedRunId);
    const plain = yield* wait(plainRunId);
    yield* TestClock.adjust(Duration.millis(60_000));

    // A later turn may still submit the result the first run owes.
    expect(yield* Fiber.join(asked)).toMatchObject({ timedOut: true, run: { id: askedRunId } });
    // Nothing can submit one for a run that never asked, so its end is the answer.
    expect(yield* Fiber.join(plain)).toMatchObject({
      timedOut: false,
      run: { id: plainRunId, status: "completed" },
    });
  }),
);

it.effect("waitForThread returns the cut run once its continuation is declined", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-declined");
    const threadId = ThreadId.make("thread:thread-management:wait-declined");
    const runId = RunId.make("run:thread-management:wait-declined");
    const subscribed = yield* Deferred.make<void>();
    const declined = yield* Deferred.make<void>();
    let pending = true;
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(pending),
          awaitRestartContinuation: () => Deferred.await(declined),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.never),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [{ id: runId, status: "cancelled" }],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    pending = false;
    yield* Deferred.succeed(declined, undefined);
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
  }),
);

it.effect("waitForThread rearms for each continuation that a declined one leaves pending", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-rearmed");
    const threadId = ThreadId.make("thread:thread-management:wait-rearmed");
    const run = (id: string, ordinal: number) =>
      ({
        id: RunId.make(id),
        ordinal,
        status: "cancelled",
        startedAt: DateTime.makeUnsafe(ordinal * 1_000),
        completedAt: DateTime.makeUnsafe(ordinal * 1_000 + 1),
      }) as unknown as OrchestrationV2Run;
    const runs = [run("run:first", 1), run("run:second", 2), run("run:third", 3)];
    const [first, second, third] = runs as [
      OrchestrationV2Run,
      OrchestrationV2Run,
      OrchestrationV2Run,
    ];
    const gates = new Map(
      yield* Effect.forEach(runs, ({ id }) =>
        Effect.all([Deferred.make<void>(), Deferred.make<void>()]).pipe(
          Effect.map(([watched, declined]) => [id, { watched, declined }] as const),
        ),
      ),
    );
    const isDeclined = ({ id }: OrchestrationV2Run) =>
      Deferred.isDoneUnsafe(gates.get(id)!.declined);
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (candidate) => Effect.sync(() => !isDeclined(candidate)),
          delegatedTaskResultPending: (_threadId, _taskId, onPendingContinuation) =>
            Effect.sync(() => {
              const pending = runs.find((candidate) => !isDeclined(candidate));
              if (pending !== undefined) onPendingContinuation?.(pending);
              return pending !== undefined;
            }),
          awaitRestartContinuation: ({ id }) =>
            Deferred.succeed(gates.get(id)!.watched, undefined).pipe(
              Effect.andThen(Deferred.await(gates.get(id)!.declined)),
            ),
          // A declined continuation records no event, so only its own settling can wake the wait.
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs,
              messages: [],
              subagents: [],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId: first.id,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    for (const { id } of [first, second, third]) {
      const { watched, declined } = gates.get(id)!;
      yield* Effect.raceFirst(Deferred.await(watched), Fiber.await(fiber));
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(declined, undefined);
    }

    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      run: { id: first.id },
      resultRun: { id: third.id },
    });
  }),
);

it.effect("delegated waits on one thread share the next read, never one already running", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-shared");
    const threadId = ThreadId.make("thread:thread-management:wait-shared");
    const runId = RunId.make("run:thread-management:wait-shared");
    const holding = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let taskStatus = "running";
    let delegatedReads = 0;
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: (_threadId, fields) =>
            Effect.gen(function* () {
              const records = {
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [
                  {
                    id: runId,
                    ordinal: 1,
                    status: "completed",
                    startedAt: DateTime.makeUnsafe(0),
                    completedAt: DateTime.makeUnsafe(1_000),
                  },
                ],
                messages: [],
                subagents: [{ status: taskStatus }],
                providerThreads: [],
              } as unknown as OrchestrationV2ThreadProjection;
              if (fields.some((field) => field === "subagents") && ++delegatedReads === 1) {
                yield* Deferred.succeed(holding, undefined);
                yield* Deferred.await(release);
              }
              return records;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const wait = service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(
        // Runs a started wait up to the held read.
        Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
        Effect.forkChild({ startImmediately: true }),
      );
    // This read sees the task still running, then its wait goes away.
    const reader = yield* wait;
    yield* Effect.raceFirst(Deferred.await(holding), Fiber.await(reader));
    taskStatus = "completed";
    const late = [yield* wait, yield* wait, yield* wait];
    yield* Fiber.interrupt(reader);

    for (const fiber of late) {
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        resultRun: { id: runId },
      });
    }
    expect(delegatedReads).toBe(2);
  }),
);

it.effect.each([
  "live",
  "no-match",
  "no-match-clear",
  "no-session",
  "unsupported-runtime",
  "held-turn",
] as const)(
  "marks background work awaited on the thread's active provider thread with state %s",
  (state) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:background-wait");
      const providerThreadId = ProviderThreadId.make("provider-thread:background-wait");
      const providerSessionId = ProviderSessionId.make("provider-session:background-wait");
      const driver = ProviderDriverKind.make("claudeAgent");
      const now = yield* DateTime.now;
      const providerThread: OrchestrationV2ProviderThread = providerThreadFixture({
        id: providerThreadId,
        driver,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerSessionId,
        appThreadId: threadId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        pendingBackgroundTasks: [{ taskId: "tests", kind: "command" }],
        contextUsage: null,
        nativeMetadata: null,
        createdAt: now,
      });
      const calls: Array<{
        providerThreadId: ProviderThreadId;
        awaited: boolean;
        needsUserAction: boolean | undefined;
      }> = [];
      const runtime = {
        driver,
        providerSessionId,
        holdsTurnForBackgroundWait:
          state === "held-turn" || state === "no-match-clear" ? true : undefined,
        ...(state === "unsupported-runtime"
          ? {}
          : {
              awaitBackgroundTasks: (input: {
                readonly providerThread: OrchestrationV2ProviderThread;
                readonly taskIds: ReadonlyArray<string>;
                readonly awaited: boolean;
                readonly needsUserAction?: boolean;
              }) =>
                Effect.sync(() => {
                  calls.push({
                    providerThreadId: input.providerThread.id,
                    awaited: input.awaited,
                    needsUserAction: input.needsUserAction,
                  });
                  return { matched: input.taskIds.filter((taskId) => taskId === "tests") };
                }),
            }),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      const layerTest = ThreadManagementServiceTestkit.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: (_id, fields, filter) => {
                if (fields.some((field) => field === "providerThreads")) {
                  expect(filter?.providerThreadIds).toEqual([providerThreadId]);
                }
                return Effect.succeed({
                  thread: {
                    id: threadId,
                    deletedAt: null,
                    activeProviderThreadId: providerThreadId,
                  },
                  providerThreads: [providerThread],
                } as unknown as OrchestrationV2ThreadProjection);
              },
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeed(state === "no-session" ? Option.none() : Option.some(runtime)),
            }),
          ),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const result = yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        return yield* service
          .awaitBackgroundTasks({
            threadId,
            taskIds: state.startsWith("no-match") ? ["finished"] : ["tests", "finished"],
            awaited: state !== "no-match-clear",
            needsUserAction: state !== "no-match",
          })
          .pipe(Effect.result);
      }).pipe(Effect.provide(Layer.merge(layerTest, ThreadCommandExecutor.layer)));

      if (state === "live") {
        expect(result).toMatchObject({
          success: { matched: ["tests"], unmatched: ["finished"] },
        });
        expect(calls).toEqual([{ providerThreadId, awaited: true, needsUserAction: true }]);
      } else if (state === "no-match") {
        expect(result).toMatchObject({
          failure: { _tag: "ThreadManagementBackgroundWaitError", reason: "unmatched" },
        });
        expect(calls).toEqual([{ providerThreadId, awaited: true, needsUserAction: false }]);
      } else if (state === "no-match-clear") {
        expect(result).toMatchObject({ success: { matched: [], unmatched: ["finished"] } });
        expect(calls).toEqual([{ providerThreadId, awaited: false, needsUserAction: false }]);
      } else {
        expect(result).toMatchObject({
          failure: {
            _tag: "ThreadManagementBackgroundWaitError",
            reason:
              state === "no-session"
                ? "unavailable"
                : state === "held-turn"
                  ? "user_action_unsupported"
                  : "unsupported",
          },
        });
        expect(calls).toEqual([]);
      }
    }),
);

it("an unmatched background wait says Workflow IDs already keep the thread working", () => {
  const error = new ThreadManagementService.ThreadManagementBackgroundWaitError({
    threadId: ThreadId.make("thread:thread-management:background-wait"),
    reason: "unmatched",
  });
  expect(error.message).toContain("Workflow");
});

it("a failed background wait says nothing was recorded and asks for another call", () => {
  const error = new ThreadManagementService.ThreadManagementBackgroundWaitError({
    threadId: ThreadId.make("thread:thread-management:background-wait"),
    reason: "failed",
  });
  expect(error.message).toContain("recorded nothing");
  expect(error.message).toContain("again with the same input before you end your turn");
});

it("an unmatched background wait explains tasks that stop with their foreground subagent", () => {
  const error = new ThreadManagementService.ThreadManagementBackgroundWaitError({
    threadId: ThreadId.make("thread:thread-management:background-wait"),
    reason: "unmatched",
    unmatchedKind: "foreground_subagent",
  });
  expect(error.message).toContain("cannot wake you");
  expect(error.message).not.toContain("None of these IDs");
});

it.effect.each([
  { status: "completed" as const, followUp: "none", settles: true },
  { status: "failed" as const, followUp: "none", settles: false },
  { status: "interrupted" as const, followUp: "none", settles: false },
  { status: "completed" as const, followUp: "notification", settles: true },
  { status: "completed" as const, followUp: "replayed-notification", settles: true },
  { status: "completed" as const, followUp: "delegated", settles: true },
  { status: "completed" as const, followUp: "failed-notification", settles: false },
  { status: "completed" as const, followUp: "held-notification", settles: true },
  { status: "completed" as const, followUp: "user", settles: false },
  { status: "completed" as const, followUp: "steered-notification", settles: false },
  // Send now cancels the queued run; its message joins the run that asked to settle.
  { status: "completed" as const, followUp: "promoted-to-steer", settles: true },
  // A delegated-completion wake cancelled unstarted because the turn already took the result.
  { status: "completed" as const, followUp: "cancelled-delegated", settles: true },
  { status: "completed" as const, followUp: "stopped-delegated", settles: false },
])("settleAfterRun handles $status with $followUp follow-up", ({ status, followUp, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-run");
    const threadId = ThreadId.make("thread:thread-management:settle-after-run");
    const runId = RunId.make("run:thread-management:settle-after-run");
    const followUpId = RunId.make(`${runId}:follow-up`);
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const replayRejected = yield* Deferred.make<void>();
    let sequence = 0;
    let sequenceReads = 0;
    let rejectedCommandId: CommandId | undefined;
    const runs = [{ id: runId, ordinal: 1, status, userMessageId: MessageId.make("original") }];
    const nextRun = {
      id: followUpId,
      ordinal: 2,
      status: "running" as OrchestrationV2Run["status"],
      userMessageId: MessageId.make("follow-up"),
      startedAt: followUp === "stopped-delegated" ? "2026-01-01T00:00:00.000Z" : null,
    };
    const dispatched: Array<string> = [];
    // The notification starts after the completed run was observed, before settlement commits.
    let raced = false;
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () =>
            Effect.sync(() => {
              if (followUp === "replayed-notification" && sequenceReads++ === 2) sequence = 1;
              return sequence;
            }),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: raced ? [...runs, nextRun] : runs,
                  turnItems: [],
                  messages: [
                    { id: MessageId.make("original"), runId, role: "user" as const },
                    {
                      id: nextRun.userMessageId,
                      runId: followUp === "promoted-to-steer" ? runId : followUpId,
                      role: "user" as const,
                      ...(followUp.endsWith("notification") ? { notification: {} } : {}),
                      ...(followUp.endsWith("delegated") ? { delegatedCompletion: {} } : {}),
                    },
                    { id: MessageId.make("reply"), runId: followUpId, role: "assistant" as const },
                    ...(followUp === "steered-notification"
                      ? [
                          {
                            id: MessageId.make("user-steer"),
                            runId: followUpId,
                            role: "user" as const,
                          },
                        ]
                      : []),
                  ].filter(
                    (message) =>
                      (filter?.messageIds === undefined ||
                        filter.messageIds.includes(message.id)) &&
                      (filter?.messageRunIds === undefined ||
                        filter.messageRunIds.includes(message.runId)) &&
                      (filter?.messageRoles === undefined ||
                        filter.messageRoles.includes(message.role)),
                  ),
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (followUp !== "none" && !raced) {
                raced = true;
                rejectedCommandId = command.commandId;
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Thread is still running",
                });
              }
              if (followUp === "replayed-notification" && command.commandId === rejectedCommandId) {
                yield* Deferred.succeed(replayRejected, undefined);
                return yield* new OrchestratorCommandPreviouslyRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  detail: "Thread is still running",
                });
              }
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .settleAfterRun({ projectId, threadId, runId })
      .pipe(Effect.forkChild);
    if (followUp !== "none") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      nextRun.status =
        followUp === "failed-notification"
          ? "failed"
          : followUp === "held-notification"
            ? "queued"
            : followUp === "promoted-to-steer" || followUp.endsWith("ed-delegated")
              ? "cancelled"
              : "completed";
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    if (followUp === "replayed-notification") {
      yield* Deferred.await(replayRejected);
      expect(dispatched).toEqual([]);
      sequence = 2;
      yield* Queue.offer(events, {
        sequence,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(fiber);
    expect(dispatched).toEqual(settles ? ["thread.settle"] : []);
  }),
);

// The agent reads a message steered in after it asked to settle and ends on a question.
it.effect.each(["steer", "promoted_queued_to_steer"] as const)(
  "settleAfterRun keeps the thread open after a %s read once the settle was requested",
  (inputIntent) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-after-steer");
      const threadId = ThreadId.make("thread:thread-management:settle-after-steer");
      const runId = RunId.make("run:thread-management:settle-after-steer");
      yield* TestClock.adjust(Duration.millis(60_000));
      const dispatched: Array<string> = [];
      const layerTest = ThreadManagementServiceTestkit.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.empty,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, ordinal: 1, status: "completed", userMessageId: "original" }],
                messages: [
                  { id: "original", runId, role: "user" },
                  { id: "steered", runId, role: "user" },
                ],
                turnItems: [
                  {
                    runId,
                    type: "user_message",
                    inputIntent,
                    status: "completed",
                    createdAt: "1970-01-01T00:01:30.000Z",
                    completedAt: "1970-01-01T00:01:30.000Z",
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      yield* service.settleAfterRun({ projectId, threadId, runId });
      expect(dispatched).toEqual([]);
    }),
);

it.effect.each([
  {
    name: "kills the thread's own agent and ends its turn",
    others: [] as ReadonlyArray<string>,
    killed: true,
    expected: { outcome: "killed", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
  {
    name: "keeps a process another working thread shares and only ends this turn",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "still settles a finished run's background work in a shared process",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    settledRun: true,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "detaches when a sibling starts a turn just before the session is released",
    others: [] as ReadonlyArray<string>,
    killed: false,
    siblingBusy: true,
    expected: { outcome: "shared", sharedWithThreadIds: [] },
    teardown: ["release", "detach"],
  },
  {
    name: "reports a teardown that has not finished in time as still releasing",
    others: [] as ReadonlyArray<string>,
    killed: false,
    releaseHangs: true,
    expected: { outcome: "releasing", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
])("Force stop $name", ({ others, killed, expected, teardown, ...row }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop");
    const providerSessionId = ProviderSessionId.make("provider-session:force-stop");
    const providerThreadId = ProviderThreadId.make("provider-thread:force-stop");
    const runId = RunId.make("run:thread-management:force-stop");
    const dispatched: Array<OrchestrationV2Command | { readonly type: string }> = [];
    const teardowns: Array<string> = [];
    const tornDown = yield* Deferred.make<void>();
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Effect.succeed(true),
          otherWorkingThreads: () => Effect.succeed(others.map((id) => ThreadId.make(id))),
          flushOutput: () => Effect.void,
          releaseUnlessBusy: () =>
            Effect.sync(() => teardowns.push("release")).pipe(
              Effect.andThen(
                "releaseHangs" in row ? Effect.never : Effect.succeed(!("siblingBusy" in row)),
              ),
            ),
          detach: () =>
            Effect.sync(() => teardowns.push("detach")).pipe(
              Effect.andThen(Deferred.succeed(tornDown, undefined)),
              Effect.asVoid,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                {
                  id: runId,
                  ordinal: 1,
                  status: "settledRun" in row ? "completed" : "running",
                  activeAttemptId: "attempt",
                },
                // A queued follow-up neither supersedes the request nor becomes the target.
                { id: RunId.make("run:queued-follow-up"), ordinal: 2, status: "queued" },
              ],
              providerThreads: [{ id: providerThreadId, appThreadId: threadId, providerSessionId }],
              providerTurns: [
                {
                  id: "provider-turn:force-stop",
                  providerThreadId,
                  runAttemptId: "attempt",
                  status: "settledRun" in row ? "completed" : "running",
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          resumeQueuedRun: () => Effect.succeed(false),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.succeed(killed),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const stopping = yield* service.forceStopThread({ threadId, runId }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(stopping)).toEqual(expected);
      expect(dispatched).toMatchObject([
        {
          type: "thread.background-work.settle",
          providerThreadId,
          reason: "Force stopped by user",
        },
      ]);
      if (teardown.at(-1) === "detach") yield* Deferred.await(tornDown);
      expect(teardowns).toEqual(teardown);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("Force stop refuses once a newer run has started, before killing anything", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop-superseded");
    let killed = false;
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                { id: RunId.make("run:stopped"), ordinal: 1, status: "running" },
                { id: RunId.make("run:newer"), ordinal: 2, status: "running" },
              ],
              providerThreads: [],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.sync(() => (killed = true)),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const error = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* Effect.flip(
        service.forceStopThread({ threadId, runId: RunId.make("run:stopped") }),
      );
    }).pipe(Effect.provide(layerTest));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }),
);

it.effect("waitForThread follows a continuation that starts between its two reads", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-race");
    const threadId = ThreadId.make("thread:thread-management:wait-race");
    const runId = RunId.make("run:thread-management:wait-race");
    const continuationId = RunId.make("run:thread-management:wait-race:2");
    let runs: Array<object> = [{ id: runId, status: "cancelled" }];
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          // The continuation commits its run and settles its effect right before this read.
          restartContinuationPending: () =>
            Effect.sync(() => {
              runs = [
                { id: runId, status: "cancelled" },
                { id: continuationId, status: "completed", restartContinuationOfRunId: runId },
              ];
              return false;
            }),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60_000 }),
    ).toMatchObject({ timedOut: false, run: { id: continuationId } });
  }),
);

it.effect.each([
  { type: "provider-thread.updated", payload: {}, deleted: false },
  { type: "turn-item.updated", payload: { status: "completed" }, deleted: false },
  { type: "runtime-request.updated", payload: { status: "resolved" }, deleted: false },
  { type: "subagent.updated", payload: { status: "completed" }, deleted: false },
  { type: "wave.settled", payload: {}, deleted: false },
  { type: "thread.deleted", payload: {}, deleted: true },
])("settleAfterRun rechecks a blocked thread on $type", ({ type, payload, deleted }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-blocked");
    const threadId = ThreadId.make("thread:thread-management:settle-blocked");
    const runId = RunId.make("run:thread-management:settle-blocked");
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const refused = yield* Deferred.make<void>();
    let blocked = true;
    let sequence = 0;
    const dispatched: Array<string> = [];
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.sync(() => sequence),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === type ? Stream.fromQueue(events) : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: {
                    id: threadId,
                    projectId,
                    deletedAt: blocked || !deleted ? null : "now",
                  },
                  runs: [{ id: runId, ordinal: 1, status: "completed", userMessageId: "original" }],
                  messages: [{ id: "original", runId, role: "user" }],
                  turnItems: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (blocked) {
                yield* Deferred.succeed(refused, undefined);
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Thread still has work",
                });
              }
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .settleAfterRun({ projectId, threadId, runId })
      .pipe(Effect.forkChild);
    yield* Deferred.await(refused);
    blocked = false;
    sequence = 1;
    yield* Queue.offer(events, {
      sequence,
      event: { type, threadId, payload },
    } as unknown as OrchestrationV2StoredEvent);
    yield* Fiber.join(fiber);
    expect(dispatched).toEqual(deleted ? [] : ["thread.settle"]);
  }),
);

it.effect.each<{ readonly limit: DispatchModes | undefined; readonly stops: boolean }>([
  { limit: undefined, stops: true },
  { limit: { runtimeMode: "full-access", interactionMode: "default" }, stops: true },
  { limit: { runtimeMode: "full-access", interactionMode: "plan" }, stops: false },
  { limit: { runtimeMode: "auto", interactionMode: "default" }, stops: false },
  { limit: { runtimeMode: "auto-accept-edits", interactionMode: "default" }, stops: false },
  { limit: { runtimeMode: "approval-required", interactionMode: "default" }, stops: false },
])("stopDelegatedTasks under $limit reaches a linked environment's task: $stops", (scenario) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:thread-management:remote-stop");
    const runId = RunId.make("run:thread-management:remote-stop");
    const taskId = NodeId.make("node:thread-management:remote-stop");
    const instanceId = ProviderInstanceId.make("codex");
    const dispatched: Array<string> = [];
    const layerTest = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              subagents: [
                subagentFixture({
                  id: taskId,
                  threadId,
                  runId,
                  parentNodeId: NodeId.make("node:thread-management:remote-stop:root"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: ProviderDriverKind.make("codex"),
                  providerInstanceId: instanceId,
                  remoteChild: {
                    environmentId: EnvironmentId.make("environment:thread-management"),
                    threadId: ThreadId.make("thread:thread-management:remote-child"),
                    label: "Linked environment",
                  },
                  prompt: "Work in a linked environment",
                  model: "gpt-5.4",
                  modelSelection: { instanceId, model: "gpt-5.4" },
                  status: "running",
                  startedAt: now,
                  updatedAt: now,
                }),
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const stop = service
      .stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:thread-management:remote-stop"),
      })
      .pipe(Effect.provideService(DispatchModeLimit, scenario.limit));

    if (scenario.stops) {
      yield* stop;
      expect(dispatched).toEqual(["delegated_task.remote.complete"]);
    } else {
      expect(yield* stop.pipe(Effect.flip)).toMatchObject({
        _tag: "OrchestratorDispatchError",
        commandType: "thread.stop",
        cause: "Cannot verify stop authority over a delegated task in a linked environment.",
      });
      expect(dispatched).toEqual([]);
    }
  }),
);
