import { assert, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  commands,
  events as testEvents,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex-restart-test");
const initialSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-a",
} satisfies ModelSelection;
const replacementSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-b",
} satisfies ModelSelection;
const seedSelection = {
  instanceId: providerInstanceId,
  model: "seed-model",
} satisfies ModelSelection;
const modelSwitches = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "user_message" && item.modelSwitch !== undefined ? [item.modelSwitch] : [],
  );
const pooledCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const exclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexProviderCapabilitiesV2,
  sessions: {
    ...CodexProviderCapabilitiesV2.sessions,
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
  },
};

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: ProviderTurnId;
}

interface RestartAdapterState {
  readonly activeTurn: ActiveTurn | null;
  readonly opened: ReadonlyArray<{
    readonly model: string | null;
    readonly cwd: string | null;
  }>;
  readonly started: ReadonlyArray<{
    readonly model: string;
    readonly cwd: string | null;
    readonly attemptId: string;
  }>;
  readonly closedSessionCount: number;
  readonly failedReplacementOpen: boolean;
}

function makeRestartAdapter(
  state: Ref.Ref<RestartAdapterState>,
  sessionCapabilities: OrchestrationV2ProviderCapabilities = pooledCapabilities,
  providerInstanceId = initialSelection.instanceId,
  interruptStatus: "interrupted" | "completed" = "interrupted",
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(sessionCapabilities),
    planSelectionTransition: ({ current, target }) =>
      Effect.succeed(
        current.model === target.model
          ? ({ type: "apply_on_next_turn" } as const)
          : ({ type: "restart_session" } as const),
      ),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const failThisOpen = yield* Ref.modify(state, (current) => {
          const shouldFail =
            sessionInput.modelSelection.model === replacementSelection.model &&
            !current.failedReplacementOpen;
          return [
            shouldFail,
            {
              ...current,
              failedReplacementOpen: current.failedReplacementOpen || shouldFail,
              opened: [
                ...current.opened,
                {
                  model: sessionInput.modelSelection.model,
                  cwd: sessionInput.runtimePolicy.cwd,
                },
              ],
            },
          ] as const;
        });
        if (failThisOpen) {
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "simulated replacement open failure",
          });
        }

        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
          model: sessionInput.modelSelection.model,
          capabilities: sessionCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* Effect.addFinalizer(() =>
          Ref.update(state, (current) => ({
            ...current,
            closedSessionCount: current.closedSessionCount + 1,
          })),
        );

        const publishTerminal = (active: ActiveTurn, status: "completed" | "interrupted") =>
          Effect.gen(function* () {
            const occurredAt = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: active.providerTurnId,
                providerThreadId: active.input.providerThread.id,
                nodeId: active.input.rootNodeId,
                runAttemptId: active.input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${active.providerTurnId}`,
                  strength: "strong",
                },
                ordinal: active.input.providerTurnOrdinal,
                status,
                startedAt: occurredAt,
                completedAt: occurredAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.input.providerThread.id,
              providerTurnId: active.providerTurnId,
              runOrdinal: active.input.runOrdinal,
              status,
              failure: null,
              threadDisposition: "reusable",
            });
          });

        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                driver,
                providerInstanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(state, (current) => ({
                ...current,
                started: [
                  ...current.started,
                  {
                    model: input.modelSelection.model,
                    cwd: input.runtimePolicy.cwd,
                    attemptId: input.attemptId,
                  },
                ],
              }));
              const active = {
                input,
                providerTurnId: ProviderTurnId.make(`provider-turn:${input.attemptId}`),
              } satisfies ActiveTurn;
              if (input.modelSelection.model === initialSelection.model) {
                const occurredAt = yield* DateTime.now;
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: active }));
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: active.providerTurnId,
                    providerThreadId: input.providerThread.id,
                    nodeId: input.rootNodeId,
                    runAttemptId: input.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${active.providerTurnId}`,
                      strength: "strong",
                    },
                    ordinal: input.providerTurnOrdinal,
                    status: "running",
                    startedAt: occurredAt,
                    completedAt: null,
                  },
                });
                return;
              }
              yield* publishTerminal(active, "completed");
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Effect.gen(function* () {
              const active = (yield* Ref.get(state)).activeTurn;
              if (active !== null) {
                const updatedAt = yield* DateTime.now;
                yield* Queue.offer(events, {
                  type: "provider_thread.updated",
                  driver,
                  providerThread: {
                    ...active.input.providerThread,
                    status: "idle",
                    updatedAt,
                  },
                });
                yield* publishTerminal(active, interruptStatus);
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: null }));
              }
            }),
          respondToRuntimeRequest: () => Effect.void,
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
}

it.live("retries a failed selection restart session open before completing", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-lifecycle");
    const threadId = ThreadId.make("thread:selection-restart-lifecycle");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const layerRegistry = ProviderAdapterRegistryTestkit.layerSingle(makeRestartAdapter(state));

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("command:selection-restart:create"),
          threadId,
          projectId: ProjectId.make("project:selection-restart"),
          title: "Selection restart",
          modelSelection: initialSelection,
          worktreePath: cwd,
        }),
      );
      const running = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:selection-restart:first"),
          threadId,
          messageId: MessageId.make("message:selection-restart:first"),
          text: "first",
          modelSelection: initialSelection,
        }),
      );
      yield* Fiber.join(running);
      yield* worker.drain();
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.isTrue(activeProjection.providerTurns.some((turn) => turn.status === "running"));
      const activeRunId = activeProjection.runs[0]?.id;
      if (activeRunId === undefined) {
        return yield* Effect.die("active restart test run is missing");
      }

      const completed = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:selection-restart:second"),
          threadId,
          messageId: MessageId.make("message:selection-restart:second"),
          text: "second",
          modelSelection: replacementSelection,
          dispatchMode: { type: "restart_active", targetRunId: activeRunId },
        }),
      );
      yield* Fiber.join(completed);
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-lifecycle" },
          layerRegistry,
        ),
      ),
    );
    const { projection, captured } = result;

    assert.lengthOf(projection.runs, 1);
    assert.lengthOf(projection.attempts, 2);
    assert.deepEqual(
      projection.attempts.map((attempt) => attempt.status),
      ["superseded", "completed"],
    );
    assert.deepEqual(
      projection.providerTurns.map((turn) => turn.status),
      ["interrupted", "completed"],
    );
    assert.isFalse(
      projection.turnItems.some(
        (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
      ),
      "selection restart supersede must not project hard-Stop interrupt items",
    );
    assert.equal(projection.runs.at(-1)?.modelSelection.model, replacementSelection.model);
    assert.deepEqual(modelSwitches(projection), [
      { from: initialSelection, to: replacementSelection },
    ]);
    assert.equal(projection.runs.at(-1)?.status, "completed");
    assert.isTrue(captured.failedReplacementOpen);
    assert.equal(captured.closedSessionCount, 0);
    assert.deepEqual(
      captured.opened.map((open) => [open.model, open.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.deepEqual(
      captured.started.map((turn) => [turn.model, turn.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.notEqual(
      projection.providerSessions[0]?.id,
      projection.providerThreads[0]?.providerSessionId,
    );
    assert.equal(
      projection.providerThreads[0]?.providerSessionId,
      projection.providerSessions.find((session) => session.model === replacementSelection.model)
        ?.id,
    );
  }),
);

// regression: #22971 an exclusive session closes on detach; that failed the run and held the queue
it.live.each(["pooled", "exclusive"] as const)(
  "a workspace handoff on a %s session completes its run and starts the queued continuation",
  (mode) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`workspace-handoff-${mode}`);
      const handoffCwd = yield* checkpointWorkspace(`workspace-handoff-${mode}-target`);
      const threadId = ThreadId.make(`thread:workspace-handoff:${mode}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: false,
      });
      const base = makeRestartAdapter(
        state,
        mode === "pooled" ? pooledCapabilities : exclusiveCapabilities,
      );
      const handoffToolId = TurnItemId.make(`turn-item:workspace-handoff:${mode}:tool`);
      // A session that closes on detach is never asked to interrupt: Claude's cannot answer.
      // Its turn is inside the handoff's own tool call, which the closed session never ends.
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] =
        mode === "pooled"
          ? base
          : {
              ...base,
              openSession: (input) =>
                Effect.gen(function* () {
                  const session = yield* base.openSession(input);
                  const toolEvents =
                    yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
                  return {
                    ...session,
                    events: Stream.merge(session.events, Stream.fromQueue(toolEvents)),
                    startTurn: (turn) =>
                      Effect.gen(function* () {
                        yield* session.startTurn(turn);
                        const now = yield* DateTime.now;
                        yield* Queue.offer(toolEvents, {
                          type: "turn_item.updated",
                          driver,
                          turnItem: turnItemFixture({
                            id: handoffToolId,
                            type: "dynamic_tool",
                            threadId: turn.threadId,
                            runId: turn.runId,
                            nodeId: turn.rootNodeId,
                            providerThreadId: turn.providerThread.id,
                            providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                            ordinal: 1,
                            status: "running",
                            title: "t3_worktree_handoff",
                            toolName: "t3-code.t3_worktree_handoff",
                            input: {},
                            output: null,
                            startedAt: now,
                            completedAt: null,
                            updatedAt: now,
                          }),
                        });
                      }),
                    interruptTurn: () => Effect.die("an exclusive handoff must not interrupt"),
                  };
                }),
            };
      const layerRegistry = ProviderAdapterRegistryTestkit.layerSingle(adapter);

      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("command:workspace-handoff:create"),
            threadId,
            projectId: ProjectId.make("project:workspace-handoff"),
            title: "Workspace handoff",
            modelSelection: initialSelection,
            worktreePath: cwd,
          }),
        );
        const running = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:workspace-handoff:first"),
            threadId,
            messageId: MessageId.make("message:workspace-handoff:first"),
            text: "move to a worktree",
            modelSelection: initialSelection,
          }),
        );
        yield* Fiber.join(running);
        yield* worker.drain();

        const settled = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.status !== "running" &&
                event.payload.status !== "queued" &&
                event.payload.status !== "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // The continuation starts from an async run.updated reaction, which drain alone does not await.
        const continuationRunning = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // What t3_worktree_handoff dispatches while the calling turn is still running.
        const bound = yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:workspace-handoff:rebind"),
          threadId,
          branch: "repro-handoff",
          worktreePath: handoffCwd,
          continuation: {
            messageId: MessageId.make("message:workspace-handoff:continuation"),
            resumeRunId: (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id,
          },
        });
        // The detach can settle the run at once, so its follow-up must exist in the same commit.
        assert.deepEqual(
          bound.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload.status] : [],
          ),
          ["queued"],
        );
        yield* Fiber.join(settled);
        yield* Fiber.join(continuationRunning);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `workspace-handoff-${mode}` },
            layerRegistry,
          ),
        ),
      );

      assert.equal(projection.thread.worktreePath, handoffCwd);
      const continuation = projection.messages.find(
        (message) => message.id === projection.runs[1]?.userMessageId,
      );
      assert.equal(continuation?.creationSource, "server");
      assert.equal(continuation?.notification?.source.kind, "system");
      assert.equal(continuation?.senderThreadId, threadId);
      assert.equal(
        projection.messages.find((message) => message.id === projection.runs[0]?.userMessageId)
          ?.text,
        "move to a worktree",
      );
      assert.equal(projection.runs[0]?.status, "completed");
      assert.isFalse(
        projection.turnItems.some(
          (item) => item.type === "run_interrupt_result" || item.type === "error",
        ),
        "an intentional workspace handoff must not project an interrupt result or a failure",
      );
      if (mode === "exclusive") {
        // regression: #39410 the handoff's tool call stayed running after its session closed.
        assert.equal(
          projection.turnItems.find((item) => item.id === handoffToolId)?.status,
          "interrupted",
        );
      }
      assert.deepEqual(
        (yield* Ref.get(state)).started.map((turn) => turn.cwd),
        [cwd, handoffCwd],
      );
    }),
);

it.effect("a late worktree handoff cannot detach another run or restart a stopped one", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("handoff-stop");
    const handoffCwd = yield* checkpointWorkspace("handoff-stop-target");
    const threadId = ThreadId.make("thread:handoff-stop");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("handoff-stop:create"),
          threadId,
          projectId: ProjectId.make("project:handoff-stop"),
          title: "Stop worktree handoff",
          modelSelection: initialSelection,
          worktreePath: cwd,
        }),
      );
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("handoff-stop:first"),
          threadId,
          messageId: MessageId.make("handoff-stop:first"),
          text: "Move to a new worktree.",
          modelSelection: initialSelection,
        }),
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const caller = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const bind = (resumeRunId: RunId) =>
        orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`handoff-stop:bind:${resumeRunId}`),
          threadId,
          worktreePath: handoffCwd,
          continuation: { messageId: MessageId.make("handoff-stop:continuation"), resumeRunId },
        });
      const refused = yield* bind(RunId.make("earlier-run")).pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath, cwd);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("handoff-stop:stop"),
        threadId,
      });
      const bound = yield* bind(caller.id);
      assert.isFalse(bound.storedEvents.some(({ event }) => event.type === "run.created"));
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.thread.worktreePath, handoffCwd);
      assert.deepEqual(
        after.runs.map((run) => run.id),
        [caller.id],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "handoff-stop" },
          ProviderAdapterRegistryTestkit.layerSingle(makeRestartAdapter(state, pooledCapabilities)),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

const stopDuringRunningWrite = Effect.fn("stopDuringRunningWrite")(function* (
  stop: Extract<OrchestrationV2Command, { type: "run.interrupt" }>,
  releaseRestart: Deferred.Deferred<void>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  // While Stop holds the thread lock, let the old turn end. Wait until the
  // replacement either queues behind Stop or commits without taking the lock.
  const attempted = yield* Deferred.make<void>();
  const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const { withLock } = locks;
  const { commitCommand, writeIfRunCurrent } = sink;
  let runningWrite: ReturnType<typeof writeIfRunCurrent> | undefined;
  const observeLock: typeof withLock = (key, effect) =>
    Object.is(effect, runningWrite)
      ? Deferred.succeed(attempted, undefined).pipe(Effect.andThen(withLock(key, effect)))
      : withLock(key, effect);
  const lock = vi.spyOn(locks, "withLock").mockImplementation(observeLock);
  const commit = vi
    .spyOn(sink, "commitCommand")
    .mockImplementation((input) =>
      input.commandId !== stop.commandId
        ? commitCommand(input)
        : Deferred.succeed(releaseRestart, undefined).pipe(
            Effect.andThen(Deferred.await(attempted)),
            Effect.andThen(commitCommand(input)),
          ),
    );
  const write = vi.spyOn(sink, "writeIfRunCurrent").mockImplementation((input) => {
    const persist = writeIfRunCurrent(input);
    if (
      !input.events.some(
        (event) => event.type === "run.updated" && event.payload.status === "running",
      )
    )
      return persist;
    runningWrite = persist.pipe(Effect.tap(() => Deferred.succeed(attempted, undefined)));
    return runningWrite;
  });
  yield* orchestrator.dispatch(stop).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        lock.mockRestore();
        write.mockRestore();
        commit.mockRestore();
      }),
    ),
  );
});

it.effect.each([
  { selection: initialSelection, outcome: "queued" },
  { selection: initialSelection, outcome: "Stop wins" },
  { selection: initialSelection, outcome: "restart wins" },
  { selection: initialSelection, outcome: "background command" },
  { selection: initialSelection, outcome: "late background command" },
  { selection: initialSelection, outcome: "cleanup fails" },
  { selection: initialSelection, outcome: "command survives" },
  { selection: replacementSelection, outcome: "queued" },
  { selection: initialSelection, outcome: "in flight" },
  { selection: replacementSelection, outcome: "in flight" },
  { selection: replacementSelection, outcome: "already stopped" },
  { selection: replacementSelection, outcome: "late terminal" },
  { selection: replacementSelection, outcome: "force stop" },
] as const)(
  "Stop during a restart to $selection.model ($outcome) targets the owning turn",
  ({ selection, outcome }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("selection-restart-stop");
      const threadId = ThreadId.make("thread:selection-restart-stop");
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const cleanupFailed = outcome === "cleanup fails" || outcome === "command survives";
      const background =
        cleanupFailed || outcome === "background command" || outcome === "late background command";
      const terminalStatus = background ? "completed" : "interrupted";
      const base = makeRestartAdapter(
        state,
        pooledCapabilities,
        providerInstanceId,
        terminalStatus,
      );
      let commandRunning = false;
      const commandId = TurnItemId.make("background-command");
      const releaseRestart = yield* Deferred.make<void>();
      const cancelling = yield* Deferred.make<void>();
      const lateTerminal =
        yield* Deferred.make<Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>>();
      const calls: Array<[ProviderSessionId, ProviderTurnId]> = [];
      const unresponsive =
        outcome === "late terminal" ||
        outcome === "force stop" ||
        outcome === "late background command";
      // Hold the soft cancel until either Stop cancels startup or the test releases it.
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...base,
        openSession: (input) =>
          base.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              hasPendingBackgroundWorkForThread: () => Effect.succeed(commandRunning),
              interruptTurn: (interrupt: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
                Effect.gen(function* () {
                  if (!interrupt.requestRuntimeRestart) {
                    yield* Deferred.succeed(lateTerminal, session.interruptTurn(interrupt));
                    yield* Deferred.succeed(cancelling, undefined);
                    yield* Deferred.await(releaseRestart);
                    return yield* session.interruptTurn(interrupt);
                  }
                  calls.push([input.providerSessionId, interrupt.providerTurnId]);
                  assert.equal(interrupt.providerThread.providerSessionId, input.providerSessionId);
                  if ((unresponsive && calls.length === 1) || outcome === "cleanup fails") {
                    return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                      driver,
                      providerThreadId: interrupt.providerThread.id,
                      providerTurnId: interrupt.providerTurnId,
                      timeoutMs: 1,
                    });
                  }
                  if (outcome !== "command survives") commandRunning = false;
                  yield* session.interruptTurn(interrupt);
                }),
            })),
          ),
      };

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const awaitRunning = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const running = yield* awaitRunning;
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("command:selection-restart-stop:create"),
            threadId,
            projectId: ProjectId.make("project:selection-restart-stop"),
            title: "Stop during restart",
            modelSelection: initialSelection,
            worktreePath: cwd,
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:selection-restart-stop:first"),
            threadId,
            messageId: MessageId.make("message:selection-restart-stop:first"),
            text: "first",
            modelSelection: initialSelection,
          }),
        );
        yield* worker.drain();
        yield* Fiber.join(running);
        const original = (yield* Ref.get(state)).activeTurn!;
        const runId = original.input.runId;
        const oldSessionId = original.input.providerThread.providerSessionId!;
        const target = {
          threadId,
          providerThreadId: original.input.providerThread.id,
          providerTurnId: original.providerTurnId,
        };

        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:selection-restart-stop:steer"),
            threadId,
            messageId: MessageId.make("message:selection-restart-stop:steer"),
            text: "Are you still going?",
            modelSelection: selection,
            dispatchMode: { type: "restart_active", targetRunId: runId },
          }),
        );
        const restarting =
          outcome === "queued" ? undefined : yield* worker.runOnce().pipe(Effect.forkScoped);
        if (restarting !== undefined) yield* Deferred.await(cancelling);
        const stop = {
          type: "run.interrupt",
          commandId: CommandId.make("command:selection-restart-stop:stop"),
          threadId,
          runId,
        } as const;
        const sendFollowUp = commands.messageDispatch({
          commandId: CommandId.make("send-follow-up"),
          threadId,
          messageId: MessageId.make("message:follow-up"),
          text: "follow up",
          modelSelection: initialSelection,
          dispatchMode: {
            type: outcome === "Stop wins" ? "queue_after_active" : "start_immediately",
          },
        });
        if (outcome === "Stop wins") {
          yield* orchestrator.dispatch(sendFollowUp);
          yield* stopDuringRunningWrite(stop, releaseRestart);
        } else if (outcome === "restart wins") {
          const replacement = yield* awaitRunning;
          yield* Deferred.succeed(releaseRestart, undefined);
          yield* Fiber.join(replacement);
          yield* Fiber.join(restarting!);
          const current = (yield* Ref.get(state)).activeTurn!;
          yield* orchestrator.dispatch(stop);
          yield* worker.drain();
          assert.notEqual(current.providerTurnId, original.providerTurnId);
          assert.deepEqual(calls, [[oldSessionId, current.providerTurnId]]);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
            "interrupted",
          );
          return;
        } else yield* orchestrator.dispatch(stop);
        if (restarting !== undefined) yield* Fiber.join(restarting);
        const pending = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(pending.runs[0]?.status, "starting");
        assert.equal(
          pending.providerThreads[0]?.providerSessionId === oldSessionId,
          selection === initialSelection,
        );
        assert.isFalse(pending.turnItems.some((item) => item.type === "run_interrupt_result"));
        assert.equal(
          pending.turnItems.find((item) => item.type === "run_interrupt_request")?.providerTurnId,
          original.providerTurnId,
        );
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-again"),
          threadId,
        });
        if (background) {
          const sink = yield* EventSink.EventSinkV2;
          commandRunning = true;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              testEvents.turnItemUpdated({
                id: "background-command",
                runId,
                occurredAt: now,
                payload: turnItemFixture({
                  ...target,
                  runId,
                  id: commandId,
                  nodeId: original.input.rootNodeId,
                  ordinal: 100,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  type: "command_execution",
                  input: "vp run dev",
                }),
              }),
            ],
          });
        }
        if (outcome === "already stopped" || (background && !unresponsive)) {
          const ended = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === terminalStatus,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          const acknowledge = yield* Deferred.await(lateTerminal);
          yield* acknowledge;
          yield* Fiber.join(ended);
          const repeated = yield* orchestrator.dispatch({
            ...stop,
            commandId: CommandId.make("stop-after-terminal"),
          });
          assert.isFalse(
            repeated.storedEvents.some(
              ({ event }) => event.type === "run.updated" || event.type === "turn-item.updated",
            ),
          );
        }
        yield* worker.drain();
        assert.deepEqual(
          calls,
          outcome === "already stopped" || outcome === "Stop wins"
            ? []
            : [[oldSessionId, original.providerTurnId]],
        );
        if (unresponsive || cleanupFailed) {
          const failed = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(failed.runs[0]?.status, "starting");
          assert.equal(failed.providerTurns[0]?.status, cleanupFailed ? "completed" : "running");
          assert.isFalse(failed.turnItems.some((item) => item.type === "run_interrupt_result"));
          assert.isTrue(
            failed.turnItems.some(
              (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
            ),
          );
          if (cleanupFailed) {
            assert.equal(failed.turnItems.find((item) => item.id === commandId)?.status, "running");
            return;
          }
          if (outcome === "force stop") {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            yield* threads.forceStopThread({ threadId, runId });
            assert.equal((yield* Ref.get(state)).closedSessionCount, 1);
          } else {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) => event.type === "run.updated" && event.payload.status === "interrupted",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
            const acknowledge = yield* Deferred.await(lateTerminal);
            yield* acknowledge;
            yield* Fiber.join(terminal);
          }
          yield* worker.drain();
        }
        const projection = yield* orchestrator.getThreadProjection(threadId);
        if (background) {
          assert.isFalse(commandRunning);
          assert.equal(
            projection.turnItems.find((item) => item.id === commandId)?.status,
            "interrupted",
          );
        }
        if (outcome !== "force stop") assert.isNull((yield* Ref.get(state)).activeTurn);
        assert.lengthOf((yield* Ref.get(state)).started, 1);
        assert.equal(projection.runs[0]?.status, "interrupted");
        assert.deepEqual(
          projection.attempts
            .filter((attempt) => attempt.runId === runId)
            .map((attempt) => attempt.status),
          ["superseded", "interrupted"],
        );
        assert.deepEqual(
          projection.providerTurns.map((turn) => turn.status),
          [terminalStatus],
        );
        assert.lengthOf(
          projection.turnItems.filter((item) => item.type === "run_interrupt_result"),
          1,
        );
        const result = projection.turnItems.find((item) => item.type === "run_interrupt_result");
        assert.equal(result?.nodeId, pending.runs[0]?.rootNodeId);
        const followUp = yield* awaitRunning;
        if (outcome === "Stop wins") {
          assert.equal(projection.runs[1]?.status, "queued");
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume-follow-up"),
            threadId,
          });
        } else yield* orchestrator.dispatch(sendFollowUp);
        yield* worker.drain();
        yield* Fiber.join(followUp);
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("late-settlement"),
          ...target,
        });
        yield* orchestrator.dispatch({
          type: "thread.interrupt.unresponsive",
          commandId: CommandId.make("late-timeout"),
          ...target,
        });
        yield* orchestrator.dispatch(stop);
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          after.runs.map((run) => run.status),
          ["interrupted", "running"],
        );
        const next = (yield* Ref.get(state)).activeTurn!;
        assert.notEqual(next.input.attemptId, original.input.attemptId);
        if (selection === replacementSelection) {
          assert.notEqual(next.input.providerThread.providerSessionId, oldSessionId);
        }
        assert.equal(
          after.providerThreads.find((thread) => thread.id === next.input.providerThread.id)
            ?.providerSessionId,
          next.input.providerThread.providerSessionId,
        );
        // Force stop also closes the event stream, whose cleanup can interrupt the same turn.
        for (const call of calls) assert.deepEqual(call, [oldSessionId, original.providerTurnId]);
      }).pipe(
        Effect.provide(
          ThreadManagementServiceTestkit.layer.pipe(
            Layer.provideMerge(
              ProviderReplayHarness.layerWithRegistry(
                { name: "selection-restart-stop" },
                ProviderAdapterRegistryTestkit.layerSingle(adapter),
                { runEffectWorker: false },
              ),
            ),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({})),
          ),
        ),
      );
    }),
);

it.live(
  "restarts the live session on a model change when a newer stopped session record exists",
  () =>
    Effect.gen(function* () {
      const name = "selection-restart-dead-stopped";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const layerRegistry = ProviderAdapterRegistryTestkit.layerSingle(
        makeRestartAdapter(state, exclusiveCapabilities),
      );

      const result = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const dispatch = (step: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) => event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                commandId: CommandId.make(`${name}:${step}`),
                threadId,
                messageId: MessageId.make(`${name}:${step}`),
                text: step,
                modelSelection,
              }),
            );
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${name}:create`),
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            title: name,
            modelSelection: seedSelection,
            worktreePath: cwd,
          }),
        );
        const first = yield* dispatch("first", seedSelection);
        const liveSession = first.providerSessions.find(
          (session) => session.status !== "stopped" && session.status !== "error",
        );
        assert.isDefined(liveSession);

        const deadAt = yield* DateTime.now;
        const deadSession: OrchestrationV2ProviderSession = {
          id: ProviderSessionId.make(`session:${name}:dead`),
          driver,
          providerInstanceId,
          status: "ready",
          cwd,
          model: seedSelection.model,
          capabilities: exclusiveCapabilities,
          createdAt: deadAt,
          updatedAt: deadAt,
          lastError: null,
        };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:${name}:dead-attached`),
              type: "provider-session.attached",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: deadSession,
            },
            {
              id: EventId.make(`event:${name}:dead-updated`),
              type: "provider-session.updated",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: {
                ...deadSession,
                status: "stopped",
                updatedAt: deadAt,
                lastError: null,
              },
            },
          ],
        });

        const switchCommandId = CommandId.make(`${name}:switch`);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: switchCommandId,
          threadId,
          modelSelection: replacementSelection,
        });
        yield* worker.drain();
        const storedSwitchEvents = yield* eventSink
          .readByCommandId({ commandId: switchCommandId })
          .pipe(Stream.runCollect);
        const detachedSessionIds = [...storedSwitchEvents].flatMap((stored) =>
          stored.event.type === "provider-session.detached"
            ? [stored.event.payload.providerSessionId]
            : [],
        );

        const second = yield* dispatch("second", replacementSelection);
        return {
          projection: second,
          captured: yield* Ref.get(state),
          liveSessionId: liveSession.id,
          detachedSessionIds,
        };
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));

      const { projection, captured } = result;
      assert.lengthOf(projection.runs, 2);
      assert.equal(projection.runs[1]?.modelSelection.model, replacementSelection.model);
      assert.deepEqual(modelSwitches(projection), [
        { from: seedSelection, to: replacementSelection },
      ]);
      assert.deepEqual(result.detachedSessionIds, [result.liveSessionId]);
      assert.equal(captured.closedSessionCount, 1);
      assert.deepEqual(
        captured.opened.map((open) => open.model),
        [seedSelection.model, replacementSelection.model],
      );
      assert.deepEqual(
        captured.started.map((turn) => turn.model),
        [seedSelection.model, replacementSelection.model],
      );
      const servingSession = projection.providerSessions.find(
        (session) =>
          session.id ===
          projection.providerThreads.find(
            (providerThread) => providerThread.id === projection.thread.activeProviderThreadId,
          )?.providerSessionId,
      );
      assert.equal(servingSession?.model, replacementSelection.model);
    }),
);

const accountSwitchModes = [
  "active",
  "idle",
  "selection-command",
  "pooled",
  "separate-home",
  "active-separate-home",
] as const;

it.live.each(accountSwitchModes)(
  "preserves native history only for compatible account switches (%s)",
  (mode) =>
    Effect.gen(function* () {
      const name = `shared-home-${mode}`;
      const active = mode === "active" || mode === "active-separate-home";
      const separateHome = mode === "separate-home" || mode === "active-separate-home";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const targetId = ProviderInstanceId.make("codex-shadow-account");
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const resumes: Array<{
        instanceId: ProviderInstanceId;
        nativeId: string | null | undefined;
      }> = [];
      const messages: string[] = [];
      const capabilities = mode === "pooled" ? pooledCapabilities : exclusiveCapabilities;
      const adapters = [providerInstanceId, targetId].map((instanceId) => {
        const base = makeRestartAdapter(state, capabilities, instanceId);
        return {
          ...base,
          openSession: (input) =>
            base.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                resumeThread: (input) =>
                  Effect.gen(function* () {
                    resumes.push({
                      instanceId,
                      nativeId: input.providerThread.nativeThreadRef?.nativeId,
                    });
                    return yield* session.resumeThread(input);
                  }),
                startTurn: (input) =>
                  Effect.gen(function* () {
                    messages.push(input.message.text);
                    yield* session.startTurn(input);
                  }),
              })),
            ),
        } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
      });
      const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        get: (instanceId) =>
          Effect.succeed(adapters.find((adapter) => adapter.instanceId === instanceId)!),
        list: () => Effect.succeed([providerInstanceId, targetId]),
        getMetadata: (instanceId) =>
          Effect.succeed({
            driver,
            continuationKey: separateHome ? `codex:home:/${instanceId}` : "codex:home:/shared",
            enabled: true,
            capabilities,
          }),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const selection = {
          ...initialSelection,
          model: active ? initialSelection.model : "complete",
        };
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${name}:create`),
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            title: name,
            modelSelection: selection,
            worktreePath: cwd,
          }),
        );
        const dispatch = (step: string, modelSelection: ModelSelection, targetRunId?: RunId) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) =>
                active && step === "first"
                  ? event.type === "provider-turn.updated" && event.payload.status === "running"
                  : event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                commandId: CommandId.make(`${name}:${step}`),
                threadId,
                messageId: MessageId.make(`${name}:${step}`),
                text: step,
                modelSelection,
                dispatchMode:
                  targetRunId === undefined
                    ? { type: "start_immediately" }
                    : { type: "restart_active", targetRunId },
              }),
            );
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        const first = yield* dispatch("first", selection);
        const originalThread = first.providerThreads.find(
          (thread) => thread.id === first.thread.activeProviderThreadId,
        )!;
        const targetSelection = { instanceId: targetId, model: "complete" };
        if (mode === "selection-command") {
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make(`${name}:switch`),
            threadId,
            modelSelection: targetSelection,
          });
          yield* worker.drain();
        }
        const second = yield* dispatch(
          "second",
          targetSelection,
          active ? first.runs[0]!.id : undefined,
        );
        const targetThread = second.providerThreads.find(
          (thread) => thread.id === second.thread.activeProviderThreadId,
        )!;
        if (separateHome) {
          assert.notEqual(targetThread.id, originalThread.id);
          assert.lengthOf(second.contextHandoffs, 1);
          assert.deepEqual(
            second.turnItems.flatMap((item) =>
              item.type === "handoff" ? [item.contextHandoffId] : [],
            ),
            [second.contextHandoffs[0]!.id],
          );
          assert.lengthOf(second.contextTransfers, 1);
          assert.isEmpty(resumes);
          assert.notEqual(messages[1], "second");
          return;
        }
        assert.equal(targetThread.id, originalThread.id);
        assert.deepEqual(targetThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(targetThread.providerInstanceId, targetId);
        assert.notEqual(targetThread.providerSessionId, originalThread.providerSessionId);
        assert.isEmpty(second.contextHandoffs);
        assert.isEmpty(second.contextTransfers);
        assert.deepEqual(resumes, [
          { instanceId: targetId, nativeId: originalThread.nativeThreadRef?.nativeId },
        ]);
        assert.deepEqual(messages, ["first", "second"]);
        assert.equal((yield* Ref.get(state)).closedSessionCount, mode === "pooled" ? 0 : 1);
        if (mode === "pooled") {
          assert.isFalse(
            second.providerSessions.some(
              (session) => session.id === originalThread.providerSessionId,
            ),
          );
        }
        const third = yield* dispatch("third", { ...selection, model: "complete" });
        const returnedThread = third.providerThreads.find(
          (thread) => thread.id === third.thread.activeProviderThreadId,
        )!;
        assert.equal(returnedThread.id, originalThread.id);
        assert.deepEqual(returnedThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(returnedThread.providerInstanceId, providerInstanceId);
        assert.isEmpty(third.contextHandoffs);
        assert.deepEqual(messages, ["first", "second", "third"]);
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));
    }),
);
