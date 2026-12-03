import { assert, describe, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Subagent,
  ProviderSessionId,
  RunAttemptId,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import { decodeDelegatedTaskLifecycle } from "@hobotnica/shared/delegatedTaskLifecycle";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import {
  driver,
  layerOrchestratorOverSql,
  layerSql,
  modelSelection,
  reconcileCommandId,
  setupWithWorkspace,
} from "./DelegatedCompletionDelivery.testkit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { pendingStoppedDelegatedTasks } from "./RestartBackgroundNote.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import type { TaskTimeoutAttempt } from "./TaskTimeouts.ts";
import { makeDelegatedTaskLifecycleOracle } from "./testkit/delegatedTaskLifecycleOracle.ts";
import { commands, events, turnItemFixture } from "./testkit/OrchestrationBuilders.ts";

const timeoutMs = 1_000;
const nativeSession = "race-native-session";
const startedModes = { runtimeMode: "full-access", interactionMode: "default" } as const;
const unsetDelivery = { _tag: "Unset" } as const;
const disposed = { _tag: "Disposed", observedByRunId: null } as const;
const claimedDelivery = { _tag: "Owed", state: "claimed", observedByRunId: null } as const;
type Lifecycle = ReturnType<
  typeof decodeDelegatedTaskLifecycle<RunId, NonNullable<OrchestrationV2Subagent["pause"]>>
>;
type Reason = "execution_timeout" | "turn_limit";
type Wake = "always" | "settled_only";

const settled = (
  outcome: "completed" | "interrupted" | "cancelled" | "failed",
  cancelledRunId: RunId | null,
  delivery: Lifecycle["delivery"],
  cancellationReason: "execution_timeout" | null = null,
): Lifecycle => ({
  _tag: "Settled",
  outcome,
  cancelledRunId,
  cancellationReason,
  delivery,
  budget: {},
});

const active = () =>
  ({
    _tag: "Active",
    status: "running",
    lastPause: null,
    delivery: unsetDelivery,
    budget: {},
  }) as const satisfies Lifecycle;

const stopping = (runId: RunId): Lifecycle => ({
  _tag: "StoppingForTimeout",
  status: "running",
  cancelledRunId: runId,
  lastPause: null,
  delivery: unsetDelivery,
  budget: {},
});

const paused = (reason: Reason, sourceRunId: RunId, occurrenceRunId?: RunId) =>
  ({
    _tag: "Paused",
    reason,
    pause: {
      reason,
      sourceRunId,
      ...(occurrenceRunId === undefined ? {} : { occurrenceRunId }),
      partialSummary: null,
      partialSummaryTruncated: false,
      requiredNativeSessionId: nativeSession,
      canContinueInSession: true,
      remainingContinuations: 3,
      startedModes,
      ...(reason === "turn_limit" ? { turnCount: 9, turnLimit: 9 } : {}),
    },
    delivery: unsetDelivery,
    budget: { autoResumePending: false },
  }) as const satisfies Lifecycle;

const holdProviderResponse = Effect.fnUntraced(function* (session: OrchestrationV2ProviderSession) {
  // Hold the provider response until a test commits it. Stop can still enqueue a real interrupt.
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const get = sessions.get;
  const unused = () => Effect.die("provider response is controlled by the race fixture");
  const spy = vi.spyOn(sessions, "get").mockImplementation((id) =>
    id !== session.id
      ? get(id)
      : Effect.succeedSome({
          driver,
          instanceId: modelSelection.instanceId,
          providerSessionId: session.id,
          providerSession: session,
          events: Stream.empty,
          ensureThread: unused,
          resumeThread: unused,
          startTurn: unused,
          steerTurn: unused,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: unused,
          readThreadSnapshot: unused,
          rollbackThread: unused,
          forkThread: unused,
        }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
});

const startFixture = Effect.fnUntraced(function* (options: {
  readonly wave?: boolean;
  readonly wake?: Wake;
  readonly reason?: Reason;
}) {
  const setup = yield* setupWithWorkspace();
  const { orchestrator, parentThreadId, parentRunId, parentNodeId, sink, request } = setup;
  const executionTimeoutMs = options.reason === "turn_limit" ? undefined : timeoutMs;
  let waveId: string | undefined;
  let task: OrchestrationV2Subagent;
  if (options.wave) {
    const { wave } = yield* orchestrator.dispatch({
      type: "wave.request",
      commandId: CommandId.make("race:wave"),
      parentThreadId,
      clientRequestId: "race",
      fingerprint: "race",
      manifest: {
        parentRunId,
        parentNodeId,
        maxParallel: 1,
        wakePolicy: "all_settled",
        seats: [
          {
            brief: "Race seat",
            modelSelection,
            ...startedModes,
            ...(executionTimeoutMs === undefined ? {} : { executionTimeoutMs }),
          },
        ],
      },
    });
    waveId = wave!.waveId;
    const { storedEvents } = yield* orchestrator.dispatch({
      type: "wave.member.launch",
      commandId: CommandId.make("race:launch"),
      parentThreadId,
      waveId,
      seatIndex: 0,
      finalAttempt: true,
    });
    task = storedEvents.flatMap(({ event }) =>
      event.type === "subagent.updated" ? [event.payload] : [],
    )[0]!;
  } else {
    const { wakeGroup: _wakeGroup, ...command } = request("race", undefined, executionTimeoutMs);
    task = yield* setup.delegate({
      ...command,
      ...(options.wake === undefined ? {} : { completionWake: options.wake }),
    });
  }
  const child = task.childThreadId!;
  const runId = yield* setup.setChildRun(child, "running");
  const { runs, attempts, providerThreads } = yield* orchestrator.getThreadRecords(child, [
    "runs",
    "attempts",
    "providerThreads",
  ]);
  const run = runs.find((row) => row.id === runId)!;
  const attempt = attempts.find((row) => row.id === run.activeAttemptId)!;
  const providerThread = providerThreads.find((row) => row.id === run.providerThreadId)!;
  const now = yield* DateTime.now;
  const sessionId = ProviderSessionId.make("race:provider-session");
  const session: OrchestrationV2ProviderSession = {
    id: sessionId,
    driver,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: "/workspace/project:group-parent",
    model: modelSelection.model,
    capabilities: CodexProviderCapabilitiesV2,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  yield* sink.write({
    events: [
      {
        type: "provider-session.updated",
        id: EventId.make("race:session"),
        threadId: child,
        occurredAt: now,
        payload: session,
      },
      events.providerThreadUpdated({
        id: "race:provider-thread",
        threadId: child,
        occurredAt: now,
        payload: {
          ...providerThread,
          providerSessionId: sessionId,
          status: "active",
          nativeThreadRef: { driver, nativeId: nativeSession, strength: "strong" },
        },
      }),
      {
        type: "run-attempt.updated",
        id: EventId.make("race:started-modes"),
        threadId: child,
        runId,
        occurredAt: now,
        payload: { ...attempt, startedModes },
      },
    ],
  });

  yield* holdProviderResponse(session);

  if (waveId !== undefined) {
    // The fixture already launched the seat and started its turn.
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* outbox.cancelUnsettled({
      threadId: parentThreadId,
      effectTypes: ["wave.member.launch"],
      reason: "Fixture launched seat",
    });
    yield* outbox.cancelUnsettled({
      threadId: child,
      effectTypes: ["provider-turn.start", "wave.member.prepare"],
      reason: "Fixture started turn",
    });
  }
  const [deadline] = yield* setup.timeouts.deadlines;
  if (executionTimeoutMs !== undefined) {
    assert.exists(deadline);
    assert.deepInclude(deadline, {
      task_id: task.id,
      parent_thread_id: parentThreadId,
      child_thread_id: child,
      child_run_id: runId,
      attempt_id: attempt.id,
    });
  }
  const endChild = Effect.fnUntraced(function* (status: "completed" | "interrupted" | "failed") {
    yield* setup.setChildRun(child, status);
    const { providerTurns } = yield* orchestrator.getThreadRecords(child, ["providerTurns"]);
    const turn = providerTurns.find((row) => row.runAttemptId === attempt.id)!;
    const completedAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          type: "provider-turn.updated",
          id: EventId.make("race:turn-ended"),
          threadId: child,
          runId,
          occurredAt: completedAt,
          payload: { ...turn, status, completedAt },
        },
      ],
    });
  });
  return { ...setup, task, child, runId, deadline, waveId, endChild, session };
});

type Fixture = Effect.Success<ReturnType<typeof startFixture>>;

const claim = Effect.fnUntraced(function* (fixture: Fixture, expected: boolean) {
  const { timeout_at: _, ...identity } = fixture.deadline!;
  assert.equal(yield* fixture.timeouts.claim(identity, yield* DateTime.now), expected);
  assert.deepStrictEqual(yield* fixture.timeouts.claimed, expected ? [identity] : []);
});

const check = Effect.fnUntraced(function* (
  fixture: Pick<Fixture, "task" | "child" | "parentThreadId" | "parentRunId" | "waveId">,
  expected: {
    readonly lifecycle: Lifecycle;
    readonly claim?: TaskTimeoutAttempt;
    readonly generation?: 2;
    readonly interrupts?: number;
    readonly continuationEffect?: "pending" | "succeeded";
    readonly pendingStarts?: ReadonlyArray<RunId>;
    readonly wave?: "running" | "stopping" | "settled";
    readonly waveStop?: "pending" | "succeeded";
  },
) {
  const { task, child, parentThreadId, parentRunId, waveId } = fixture;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const parent = yield* orchestrator.getThreadRecords(parentThreadId, ["runs", "subagents"]);
  const row = parent.subagents.find(({ id }) => id === task.id)!;
  assert.deepStrictEqual(decodeDelegatedTaskLifecycle(row), expected.lifecycle);
  const sql = yield* SqlClient.SqlClient;
  const timeouts = yield* projection.taskTimeouts;
  assert.deepStrictEqual(
    yield* timeouts.claimed,
    expected.claim === undefined ? [] : [expected.claim],
  );
  assert.deepStrictEqual(yield* timeouts.deadlines, []);
  const [timer] = yield* sql`
    SELECT timeout_at, attempt_id, claimed_attempt_id, claimed_at
    FROM orchestration_v2_projection_task_timeouts WHERE task_id = ${task.id}
  `;
  if (task.executionTimeoutMs !== undefined) assert.exists(timer);
  if (expected.claim !== undefined) {
    assert.include(timer, {
      timeout_at: null,
      attempt_id: expected.claim.attempt_id,
      claimed_attempt_id: expected.claim.attempt_id,
    });
    assert.isString(timer?.claimed_at);
  } else if (timer !== undefined) {
    assert.deepStrictEqual(timer, {
      timeout_at: null,
      attempt_id: null,
      claimed_attempt_id: null,
      claimed_at: null,
    });
  }
  const cohort = parent.runs.find(({ id }) => id === parentRunId)!.delegatedCompletion!;
  assert.equal(cohort.nextGeneration, expected.generation === undefined ? 2 : 3);
  assert.equal(cohort.delivery?.generation, expected.generation);
  if (expected.generation !== undefined)
    assert.deepStrictEqual(cohort.delivery?.taskIds, [task.id]);
  const effects = yield* sql<{ effect_type: string; status: string }>`
    SELECT effect_type, status FROM orchestration_v2_effect_outbox
    WHERE (thread_id = ${child} AND effect_type IN ('provider-turn.interrupt', 'provider-runtime.continue'))
       OR (thread_id = ${parentThreadId} AND effect_type = 'delegated-tasks.stop')
  `;
  assert.lengthOf(
    effects.filter(({ effect_type }) => effect_type === "provider-turn.interrupt"),
    expected.interrupts ?? 0,
  );
  assert.deepStrictEqual(
    effects
      .filter(({ effect_type }) => effect_type === "provider-runtime.continue")
      .map(({ status }) => status),
    expected.continuationEffect === undefined ? [] : [expected.continuationEffect],
  );
  if (expected.pendingStarts !== undefined) {
    const starts = yield* sql<{ run_id: RunId }>`
      SELECT json_extract(payload_json, '$.runId') AS run_id
      FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${child} AND effect_type = 'provider-turn.start' AND status = 'pending'
      ORDER BY rowid
    `;
    assert.deepStrictEqual(
      starts.map(({ run_id }) => run_id),
      expected.pendingStarts,
    );
  }
  assert.deepStrictEqual(
    effects
      .filter(({ effect_type }) => effect_type === "delegated-tasks.stop")
      .map(({ status }) => status),
    expected.waveStop === undefined ? [] : [expected.waveStop],
  );
  const waves = yield* (yield* EventSink.EventSinkV2).waves!.active(parentThreadId);
  if (waveId === undefined) {
    assert.deepStrictEqual(waves, []);
  } else {
    const wave = yield* orchestrator.getWave(parentThreadId, waveId);
    assert.equal(wave?.wave.status, expected.wave);
    assert.equal(wave?.wave.settled_members, expected.wave === "settled" ? 1 : 0);
  }
});

const stopParent = (fixture: Fixture) =>
  fixture.orchestrator.dispatch({
    type: "thread.stop",
    commandId: CommandId.make("race:parent-stop"),
    threadId: fixture.parentThreadId,
    reason: "Stop the parent and its delegated work.",
  });

const checkParentStop = Effect.fnUntraced(function* (
  fixture: Pick<Fixture, "task" | "child" | "parentThreadId" | "parentRunId" | "waveId" | "runId">,
  interrupts: number,
  stopEffect: "pending" | "succeeded" = "pending",
) {
  yield* check(fixture, {
    lifecycle: settled("interrupted", null, disposed),
    interrupts,
    waveStop: stopEffect,
  });
  const { task, child, parentThreadId, parentRunId, runId } = fixture;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { turnItems } = yield* orchestrator.getThreadRecords(child, ["turnItems"], {
    turnItemTypes: ["run_interrupt_request"],
  });
  assert.deepStrictEqual(
    turnItems.map((item) => item.runId),
    interrupts > 0 ? [runId] : [],
  );
  const parent = yield* orchestrator.getThreadRecords(parentThreadId, [
    "runs",
    "subagents",
    "messages",
    "attempts",
    "providerTurns",
    "nodes",
    "turnItems",
  ]);
  const row = parent.subagents.find(({ id }) => id === task.id)!;
  assert.isUndefined(row.cancellationReason);
  assert.isUndefined(row.cancelledRunId);
  assert.equal(parent.nodes.find(({ id }) => id === task.id)?.status, "interrupted");
  assert.equal(
    parent.turnItems.find((item) => item.type === "subagent" && item.subagentId === task.id)
      ?.status,
    "interrupted",
  );
  assert.isFalse(parent.messages.some((message) => message.delegatedCompletion !== undefined));
  assert.deepStrictEqual(
    pendingStoppedDelegatedTasks({
      ...parent,
      providerThreadId: parent.runs.find(({ id }) => id === parentRunId)!.providerThreadId,
      compactionMessageIds: new Set(),
    }).map(({ id }) => id),
    [task.id],
  );
});

const timeoutCommandId = ({ task, deadline }: Pick<Fixture, "task" | "deadline">) =>
  CommandId.make(`command:system:execution-timeout:${task.id}:${deadline!.attempt_id}`);

const runParentStopDuringInterrupt = Effect.fnUntraced(function* (child: ThreadId) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  yield* outbox.cancelUnsettled({
    threadId: child,
    effectTypes: ["provider-turn.start"],
    reason: "Fixture started turn",
  });
  const interrupt = Option.getOrThrow(yield* outbox.claimNext({ workerId: "provider-transport" }));
  assert.equal(interrupt.request.type, "provider-turn.interrupt");
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  assert.isTrue(yield* worker.runOnce());
});

const cancel = ({ orchestrator, parentThreadId, task, child }: Fixture) =>
  orchestrator.cancelDelegatedTask({
    parentThreadId,
    taskId: task.id,
    command: {
      type: "thread.stop",
      commandId: CommandId.make("race:cancel"),
      threadId: child,
      stopDelegatedTasks: false,
    },
    stopDescendants: () => Effect.void,
  });

const stopPaused = ({
  task,
  parentThreadId,
  parentRunId,
}: Pick<Fixture, "task" | "parentThreadId" | "parentRunId">) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "subagent.stop",
      commandId: CommandId.make("race:stop-paused"),
      threadId: parentThreadId,
      runId: parentRunId,
      subagentId: task.id,
    }),
  );

const capChild = Effect.fnUntraced(function* ({
  child,
  runId,
  projection,
  sink,
  endChild,
}: Fixture) {
  const run = (yield* projection.getRun(child, runId))!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.turnItemUpdated({
        id: "race:turn-limit",
        runId,
        occurredAt: now,
        payload: turnItemFixture({
          id: TurnItemId.make("race:turn-limit"),
          threadId: child,
          runId,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          ordinal: 2,
          status: "failed",
          title: "Turn limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: {
            class: "turn_limit_reached",
            code: "max_turn_requests",
            message: "Turn limit reached",
            retryable: null,
            turnLimit: { canContinueInSession: true, turnCount: 9, turnLimit: 9 },
          },
        }),
      }),
    ],
  });
  yield* endChild("failed");
});

function audited<A, E, R>(
  test: (runtime: ReturnType<typeof layerOrchestratorOverSql>) => Effect.Effect<A, E, R>,
) {
  return Effect.suspend(() => {
    const oracle = makeDelegatedTaskLifecycleOracle({ preserveHistoryAcrossStores: true });
    return test(layerOrchestratorOverSql(oracle)).pipe(
      Effect.tap(() => Effect.sync(() => assert.isAbove(oracle.observedEvents, 2))),
      Effect.ensuring(Effect.sync(oracle.assertLegal)),
    );
  }).pipe(Effect.provide(layerSql));
}

const cancelCases = (["before claim", "after claim", "after marker"] as const).flatMap((timeout) =>
  (["running", "ended"] as const).flatMap((child) =>
    (["completed", "interrupted"] as const).map((result) => ({
      race: child === "running" ? "R1" : "R2",
      timeout,
      child,
      result,
    })),
  ),
);

describe("delegated task lifecycle interleavings", () => {
  it.effect.each(cancelCases)(
    "$race cancel $timeout with child $child ($result)",
    ({ timeout, child: cut, result }) =>
      audited((runtime) =>
        Effect.gen(function* () {
          const fixture = yield* startFixture({ wake: "always" });
          const { child, runId, orchestrator, endChild, settle, timeouts, projection } = fixture;
          yield* TestClock.adjust(timeoutMs);
          if (timeout !== "before claim") {
            yield* claim(fixture, true);
            if (timeout === "after marker") {
              yield* orchestrator.startTaskTimeouts;
              assert.isTrue(yield* projection.hasRunInterruptRequest(child, runId));
            }
          }
          if (cut === "ended") yield* endChild(result);
          if (timeout !== "before claim") {
            const { timeout_at: _, ...identity } = fixture.deadline!;
            yield* check(fixture, {
              lifecycle: timeout === "after marker" ? stopping(runId) : active(),
              claim: identity,
              interrupts: Number(timeout === "after marker"),
            });
          }
          yield* cancel(fixture);
          if (timeout === "before claim") yield* claim(fixture, false);
          assert.deepStrictEqual(yield* timeouts.claimed, []);
          const interrupts = Number(timeout === "after marker") + Number(cut === "running");
          if (cut === "running") {
            yield* check(fixture, {
              lifecycle: {
                ...active(),
                _tag: "Cancelling",
                cancelledRunId: runId,
                wasPaused: false,
                delivery: disposed,
              },
              interrupts,
            });
            yield* endChild(result);
          }
          yield* settle(child, runId);
          const completedFirst = cut === "ended" && timeout === "before claim";
          yield* check(fixture, {
            lifecycle: completedFirst
              ? settled(result, null, claimedDelivery)
              : settled("interrupted", runId, disposed),
            ...(completedFirst ? { generation: 2 } : {}),
            interrupts,
          });
        }).pipe(Effect.provide(runtime)),
      ),
  );

  const completionCases = (
    [
      "projection before claim",
      "settlement before claim",
      "claim before projection",
      "marker before projection",
    ] as const
  ).flatMap((order) => (["always", "settled_only"] as const).map((wake) => ({ order, wake })));

  it.effect.each(completionCases)("R3 $order ($wake delivery)", ({ order, wake }) =>
    audited((runtime) =>
      Effect.gen(function* () {
        const fixture = yield* startFixture({ wake });
        const { child, runId, orchestrator, endChild, settle } = fixture;
        yield* TestClock.adjust(timeoutMs);
        const timeoutWins =
          order === "claim before projection" || order === "marker before projection";
        if (timeoutWins) yield* claim(fixture, true);
        if (order === "marker before projection") yield* orchestrator.startTaskTimeouts;
        yield* endChild("completed");
        if (order === "settlement before claim") yield* settle(child, runId);
        if (!timeoutWins) yield* claim(fixture, false);
        if (order === "claim before projection") {
          yield* settle(child, runId);
          const { timeout_at: _, ...identity } = fixture.deadline!;
          yield* check(fixture, { lifecycle: active(), claim: identity });
          yield* orchestrator.startTaskTimeouts;
        }
        yield* settle(child, runId);
        yield* check(fixture, {
          lifecycle: settled(
            timeoutWins ? "cancelled" : "completed",
            timeoutWins ? runId : null,
            wake === "always" ? claimedDelivery : unsetDelivery,
            timeoutWins ? "execution_timeout" : null,
          ),
          ...(wake === "always" ? { generation: 2 } : {}),
          interrupts: order === "marker before projection" ? 1 : 0,
        });
      }).pipe(Effect.provide(runtime)),
    ),
  );

  it.effect.each([
    "provider fails after Stop",
    "ended",
    "marker first",
    "Stop worker done",
    "replacement",
    "replacement after Stop",
  ] as const)("A7 settles a child as parent-stopped with the timeout cut at %s", (cut) =>
    audited((runtime) =>
      Effect.gen(function* () {
        const fixture = yield* startFixture({});
        const { child, runId, orchestrator, endChild, settle, timeouts } = fixture;
        const markerFirst = cut === "marker first" || cut === "Stop worker done";
        if (!markerFirst) yield* stopParent(fixture);
        yield* TestClock.adjust(timeoutMs);
        yield* claim(fixture, true);
        if (markerFirst) {
          yield* orchestrator.startTaskTimeouts;
          yield* check(fixture, {
            lifecycle: stopping(runId),
            claim: (yield* timeouts.claimed)[0]!,
            interrupts: 1,
          });
          yield* stopParent(fixture);
        }
        if (cut === "Stop worker done") {
          yield* runParentStopDuringInterrupt(child);
          const { turnItems } = yield* orchestrator.getThreadRecords(child, ["turnItems"], {
            turnItemRunIds: [runId],
            turnItemTypes: ["run_interrupt_request"],
          });
          assert.deepInclude(turnItems[0], {
            message: "Stop the parent and its delegated work.",
          });
        }
        const a7Stop = cut === "provider fails after Stop" || cut === "replacement after Stop";
        const interrupt = a7Stop || markerFirst;
        if (a7Stop) {
          yield* orchestrator.startTaskTimeouts;
          const [effect] = yield* EffectOutbox.EffectOutboxV2.use((outbox) =>
            outbox.listByCommandId(timeoutCommandId(fixture)),
          );
          assert.equal(effect?.request.type, "provider-turn.interrupt");
          assert.deepStrictEqual(
            (yield* timeouts.claimed).map((claim) => claim.child_run_id),
            [runId],
          );
        }
        let replacement: RunId | undefined;
        if (cut === "replacement" || cut === "replacement after Stop") {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make("race:replace"),
              threadId: child,
              messageId: MessageId.make("race:replace"),
              text: "New user work",
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          replacement = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
            (run) => run.id !== runId,
          )!.id;
          yield* fixture.setChildRun(child, "running", replacement);
        }
        yield* endChild(a7Stop ? "failed" : markerFirst ? "interrupted" : "completed");
        if (!interrupt) yield* orchestrator.startTaskTimeouts;
        yield* settle(child, runId);
        yield* checkParentStop(
          fixture,
          cut === "Stop worker done" ? 2 : Number(interrupt),
          cut === "Stop worker done" ? "succeeded" : "pending",
        );
        if (!markerFirst) {
          const timeoutEvents = yield* fixture.sink
            .readByCommandId({
              commandId: timeoutCommandId(fixture),
            })
            .pipe(Stream.runCollect);
          assert.isFalse(
            timeoutEvents.some(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === fixture.task.id &&
                (event.payload.cancelledRunId !== undefined ||
                  event.payload.cancellationReason !== undefined),
            ),
          );
        }
        if (replacement !== undefined)
          assert.equal((yield* fixture.projection.getRun(child, replacement))?.status, "running");
      }).pipe(Effect.provide(runtime)),
    ),
  );

  it.effect.each(["claim", "child Stop receipt"] as const)(
    "A7 recovers a parent-stopped child after crashing at the %s",
    (cut) =>
      audited((runtime) =>
        Effect.gen(function* () {
          const fixture = yield* Effect.gen(function* () {
            const fixture = yield* startFixture({});
            const { orchestrator, timeouts } = fixture;
            yield* stopParent(fixture);
            yield* TestClock.adjust(timeoutMs);
            yield* claim(fixture, true);
            if (cut === "child Stop receipt") {
              yield* orchestrator.startTaskTimeouts;
              assert.isTrue(
                yield* fixture.projection.hasRunInterruptRequest(fixture.child, fixture.runId),
              );
              assert.lengthOf(yield* timeouts.claimed, 1);
            }
            return fixture;
          }).pipe(Effect.scoped, Effect.provide(Layer.fresh(runtime)));

          yield* Effect.gen(function* () {
            const { child, runId, session } = fixture;
            yield* holdProviderResponse(session);
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projection = yield* ProjectionStore.ProjectionStoreV2;
            const sink = yield* EventSink.EventSinkV2;
            const commandId = timeoutCommandId(fixture);
            const read = vi.spyOn(sink, "readByCommandId");
            yield* Effect.addFinalizer(() => Effect.sync(() => read.mockRestore()));
            yield* orchestrator.startTaskTimeouts;
            if (cut === "child Stop receipt")
              assert.isTrue(read.mock.calls.some(([query]) => query.commandId === commandId));
            const timeouts = yield* projection.taskTimeouts;
            assert.lengthOf(yield* timeouts.claimed, 1);
            const run = (yield* projection.getRun(child, runId))!;
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                events.runUpdated({
                  id: "race:run-ended-after-restart",
                  threadId: child,
                  runId,
                  occurredAt: now,
                  payload: { ...run, status: "interrupted", completedAt: now },
                }),
              ],
            });
            yield* orchestrator.recoverDelegatedTask(child, { sourceRunId: runId });
            yield* checkParentStop(fixture, 1);
          }).pipe(Effect.provide(Layer.fresh(runtime)));
        }),
      ),
  );

  const independentInterrupts = (["run interrupt", "Stop without children"] as const).flatMap(
    (disposal) =>
      [false, true].map((independentChildInterrupt) => ({ disposal, independentChildInterrupt })),
  );

  it.effect.each(independentInterrupts)(
    "enforces a live child's execution timeout after parent $disposal (independent interrupt: $independentChildInterrupt)",
    ({ disposal, independentChildInterrupt }) =>
      audited((runtime) =>
        Effect.gen(function* () {
          const fixture = yield* startFixture({});
          const { child, runId, orchestrator, endChild, settle, parentThreadId, parentRunId } =
            fixture;
          if (disposal === "run interrupt") {
            const parent = (yield* fixture.projection.getRun(parentThreadId, parentRunId))!;
            const now = yield* DateTime.now;
            const attemptId = RunAttemptId.make("race:parent-attempt");
            yield* fixture.sink.write({
              events: [
                events.runUpdated({
                  id: "race:parent-attempt-active",
                  threadId: parentThreadId,
                  runId: parentRunId,
                  occurredAt: now,
                  payload: { ...parent, activeAttemptId: attemptId },
                }),
                {
                  type: "run-attempt.updated",
                  id: EventId.make("race:parent-attempt"),
                  threadId: parentThreadId,
                  runId: parentRunId,
                  occurredAt: now,
                  payload: {
                    id: attemptId,
                    runId: parentRunId,
                    attemptOrdinal: 1,
                    rootNodeId: parent.rootNodeId!,
                    providerInstanceId: parent.providerInstanceId,
                    providerThreadId: parent.providerThreadId!,
                    providerTurnId: null,
                    reason: "initial",
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                },
              ],
            });
          }
          const command = { commandId: CommandId.make("race:dispose"), threadId: parentThreadId };
          yield* orchestrator.dispatch(
            disposal === "run interrupt"
              ? { ...command, type: "run.interrupt", runId: parentRunId }
              : { ...command, type: "thread.stop", stopDelegatedTasks: false },
          );
          yield* TestClock.adjust(timeoutMs);
          yield* claim(fixture, true);
          if (independentChildInterrupt) {
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("race:independent-child-interrupt"),
              threadId: child,
              runId,
            });
            assert.isTrue(yield* fixture.projection.hasRunInterruptRequest(child, runId));
          }
          yield* orchestrator.startTaskTimeouts;
          const { turnItems } = yield* orchestrator.getThreadRecords(child, ["turnItems"], {
            turnItemTypes: ["run_interrupt_request"],
          });
          assert.deepStrictEqual(
            turnItems.map((item) => item.runId),
            [runId],
          );
          yield* endChild("interrupted");
          yield* settle(child, runId);
          yield* check(fixture, {
            lifecycle: settled("cancelled", runId, disposed, "execution_timeout"),
            interrupts: independentChildInterrupt ? 2 : 1,
          });
        }).pipe(Effect.provide(runtime)),
      ),
  );

  it.effect("preserves the execution timeout when parent Stop reaches an already paused task", () =>
    audited((runtime) =>
      Effect.gen(function* () {
        const fixture = yield* startFixture({});
        const { child, runId, orchestrator, endChild, settle } = fixture;
        yield* TestClock.adjust(timeoutMs);
        yield* claim(fixture, true);
        yield* orchestrator.startTaskTimeouts;
        yield* endChild("interrupted");
        yield* settle(child, runId);
        yield* check(fixture, { lifecycle: paused("execution_timeout", runId), interrupts: 1 });
        yield* stopParent(fixture);
        yield* runParentStopDuringInterrupt(child);
        yield* check(fixture, {
          lifecycle: settled("cancelled", runId, disposed, "execution_timeout"),
          interrupts: 1,
          waveStop: "succeeded",
        });
      }).pipe(Effect.provide(runtime)),
    ),
  );

  const waveOrders = [
    "worker before child ends",
    "stop before child ends",
    "stop before settlement",
    "stop after pause",
  ] as const;
  const waveCases = [
    ...(["execution_timeout", "turn_limit"] as const).flatMap((reason) =>
      waveOrders.map((order) => ({ reason, order })),
    ),
    ...(["stop before claim", "worker before claim"] as const).map((order) => ({
      reason: "execution_timeout" as const,
      order,
    })),
  ];

  it.effect.each(waveCases)("R4 $reason and $order", ({ reason, order }) =>
    audited((runtime) =>
      Effect.gen(function* () {
        const fixture = yield* startFixture({ reason, wave: true });
        const { orchestrator, parentThreadId, waveId, runId, child, endChild, settle } = fixture;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const stopBeforeClaim = order === "stop before claim" || order === "worker before claim";
        const workerFirst = order === "worker before child ends" || order === "worker before claim";
        const expire = Effect.gen(function* () {
          yield* TestClock.adjust(timeoutMs);
          yield* claim(fixture, order !== "worker before claim");
          yield* orchestrator.startTaskTimeouts;
        });
        if (reason === "execution_timeout" && !stopBeforeClaim) yield* expire;
        const end = reason === "turn_limit" ? capChild(fixture) : endChild("interrupted");
        const beforeEnd = workerFirst || stopBeforeClaim || order === "stop before child ends";
        const afterPause = order === "stop after pause";
        if (!beforeEnd) yield* end;
        if (afterPause) {
          yield* settle(child, runId);
          yield* check(fixture, {
            lifecycle: paused(reason, runId),
            wave: "running",
            interrupts: reason === "execution_timeout" ? 1 : 0,
          });
        }
        const commandId = CommandId.make("race:wave-stop");
        yield* orchestrator.dispatch({
          type: "wave.stop",
          commandId,
          threadId: parentThreadId,
          waveId: waveId!,
        });
        assert.equal(
          (yield* orchestrator.getWave(parentThreadId, waveId!))?.wave.status,
          "stopping",
        );
        const [stopEffect] = yield* outbox.listByCommandId(commandId);
        assert.deepInclude(stopEffect, {
          status: "pending",
          request: { type: "delegated-tasks.stop", waveId },
        });
        // The timeout's provider transport is already in flight while the wave worker handles Stop.
        const leasedInterrupt =
          order === "worker before child ends" && reason === "execution_timeout"
            ? Option.getOrThrow(yield* outbox.claimNext({ workerId: "provider-transport" }))
            : undefined;
        if (leasedInterrupt !== undefined)
          assert.equal(leasedInterrupt.request.type, "provider-turn.interrupt");
        if (workerFirst) {
          assert.isTrue(yield* worker.runOnce());
          assert.equal(Option.getOrThrow(yield* outbox.get(stopEffect!.id)).status, "succeeded");
        }
        if (stopBeforeClaim) yield* expire;
        if (beforeEnd) yield* end;
        if (leasedInterrupt !== undefined)
          assert.isTrue(
            yield* outbox.succeed({ effectId: leasedInterrupt.id, workerId: "provider-transport" }),
          );
        if (!afterPause) yield* settle(child, runId);
        yield* worker.drain();
        const timedOut = reason === "execution_timeout" && order !== "worker before claim";
        yield* check(fixture, {
          lifecycle: settled(
            afterPause || timedOut
              ? "cancelled"
              : reason === "turn_limit"
                ? "failed"
                : "interrupted",
            timedOut || afterPause ? runId : null,
            afterPause ? disposed : unsetDelivery,
            timedOut ? "execution_timeout" : null,
          ),
          wave: "settled",
          waveStop: "succeeded",
          interrupts: Number(timedOut) + Number(workerFirst),
        });
      }).pipe(Effect.provide(runtime)),
    ),
  );

  const crashCases = (["running", "interrupted"] as const).flatMap((childAtCrash) =>
    (
      [
        "R5 recover claim",
        "R6 stop recovered pause",
        "R7 continue direct user turn",
        "R7 legacy cancelled pause",
      ] as const
    ).map((afterRestart) => ({ childAtCrash, afterRestart })),
  );

  const restart = (threadId: ThreadId, runId: RunId, cut: string) =>
    Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`race:restart:${cut}`),
          threadId,
          messageId: MessageId.make(`race:restart:${cut}`),
          text: "Continue where you left off.",
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
          restartContinuationOfRunId: runId,
        }),
      ),
    );

  const restartBlocked = (threadId: ThreadId, runId: RunId) =>
    Orchestrator.OrchestratorV2.use((orchestrator) =>
      Effect.gen(function* () {
        const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
        return yield* restartStopRequested(
          orchestrator.getThreadRecords,
          orchestrator.isTaskTimeoutClaimed,
          thread,
          runs.find(({ id }) => id === runId)!,
          runs,
        );
      }),
    );

  it.effect.each(crashCases)(
    "$afterRestart with child $childAtCrash at crash",
    ({ childAtCrash, afterRestart }) =>
      audited((runtime) =>
        Effect.gen(function* () {
          const { fixture, identity, previous } = yield* Effect.gen(function* () {
            const fixture = yield* startFixture({});
            const { orchestrator, timeouts, child, runId, endChild, projection } = fixture;
            // Park the timer after SQLite commits the claim and before it can dispatch Stop.
            const committed = yield* Deferred.make<void>();
            const realClaim = timeouts.claim;
            const spy = vi
              .spyOn(timeouts, "claim")
              .mockImplementation((attempt, at) =>
                realClaim(attempt, at).pipe(
                  Effect.tap((won) =>
                    won
                      ? Deferred.succeed(committed, undefined).pipe(
                          Effect.andThen(Effect.interruptible(Effect.never)),
                        )
                      : Effect.void,
                  ),
                ),
              );
            yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
            yield* orchestrator.startTaskTimeouts;
            yield* TestClock.adjust(timeoutMs);
            yield* Deferred.await(committed);
            if (childAtCrash === "interrupted") yield* endChild("interrupted");
            const { timeout_at: _, ...identity } = fixture.deadline!;
            yield* check(fixture, { lifecycle: active(), claim: identity });
            assert.isFalse(yield* projection.hasRunInterruptRequest(child, runId));
            const { task, parentThreadId, parentRunId, waveId } = fixture;
            return {
              fixture: { task, parentThreadId, parentRunId, waveId, child, runId },
              identity,
              previous: orchestrator,
            };
          }).pipe(Effect.scoped, Effect.provide(Layer.fresh(runtime)));

          yield* Effect.gen(function* () {
            const { child, runId } = fixture;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            assert.notStrictEqual(orchestrator, previous);
            const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
            const projection = yield* ProjectionStore.ProjectionStoreV2;
            yield* recovery.recover;
            yield* orchestrator.recoverDelegatedTasks;
            const queuedContinuation =
              childAtCrash === "running" ? { continuationEffect: "pending" as const } : {};
            yield* check(fixture, { lifecycle: active(), claim: identity, ...queuedContinuation });
            assert.equal(
              (yield* projection.getRun(child, runId))?.status,
              childAtCrash === "running" ? "cancelled" : "interrupted",
            );
            assert.isTrue(yield* restartBlocked(child, runId));
            yield* restart(child, runId, "before-timeout-replay");
            assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);

            yield* orchestrator.startTaskTimeouts;
            yield* check(fixture, {
              lifecycle: paused("execution_timeout", runId),
              ...queuedContinuation,
            });
            assert.isFalse(yield* projection.hasRunInterruptRequest(child, runId));

            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();
            const handledContinuation =
              childAtCrash === "running" ? { continuationEffect: "succeeded" as const } : {};
            yield* check(fixture, {
              lifecycle: paused("execution_timeout", runId),
              ...handledContinuation,
            });

            if (afterRestart === "R6 stop recovered pause") {
              yield* stopPaused(fixture);
              yield* check(fixture, {
                lifecycle: settled("cancelled", runId, disposed, "execution_timeout"),
                ...handledContinuation,
              });
            }
            const legacyPause = afterRestart === "R7 legacy cancelled pause";
            if (legacyPause) {
              const sql = yield* SqlClient.SqlClient;
              const at = DateTime.formatIso(yield* DateTime.now);
              yield* sql`
                UPDATE orchestration_v2_projection_subagents
                SET status = 'cancelled', payload_json = json_set(
                  payload_json, '$.status', 'cancelled', '$.completedAt', ${at})
                WHERE subagent_id = ${fixture.task.id}
              `;
              const parent = yield* orchestrator.getThreadRecords(fixture.parentThreadId, [
                "subagents",
              ]);
              const row = parent.subagents.find(({ id }) => id === fixture.task.id)!;
              assert.equal(decodeDelegatedTaskLifecycle(row)._tag, "Unrecognized");
              assert.equal(row.status, "cancelled");
              assert.equal(row.workState, "paused");
              assert.equal(row.pause?.sourceRunId, runId);
            }
            assert.isTrue(yield* restartBlocked(child, runId));
            yield* restart(child, runId, "after-timeout-replay");
            assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);

            if (afterRestart === "R7 continue direct user turn" || legacyPause) {
              yield* orchestrator.dispatch(
                commands.messageDispatch({
                  commandId: CommandId.make("race:direct-user"),
                  threadId: child,
                  messageId: MessageId.make("race:direct-user"),
                  text: "Inspect this manually.",
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                }),
              );
              const user = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.at(-1)!;
              assert.notEqual(user.id, runId);
              assert.isUndefined(user.delegatedTaskId);
              const sink = yield* EventSink.EventSinkV2;
              const now = yield* DateTime.now;
              yield* sink.write({
                commandId: reconcileCommandId("race:user-run-cancelled"),
                events: [
                  events.runUpdated({
                    id: "race:user-run-cancelled",
                    runId: user.id,
                    occurredAt: now,
                    payload: { ...user, startedAt: now, status: "cancelled", completedAt: now },
                  }),
                ],
              });
              assert.isFalse(yield* restartBlocked(child, user.id));
              yield* restart(child, user.id, "direct-user");
              const continued = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.at(
                -1,
              )!;
              assert.equal(continued.restartContinuationOfRunId, user.id);
              assert.isUndefined(continued.delegatedTaskId);
              if (!legacyPause)
                yield* check(fixture, {
                  lifecycle: paused("execution_timeout", runId),
                  ...handledContinuation,
                  pendingStarts: [user.id, continued.id],
                });
            }
          }).pipe(Effect.provide(Layer.fresh(runtime)));
        }),
      ),
  );

  const refundCases = (["execution_timeout", "turn_limit"] as const).flatMap((reason) =>
    (
      [
        "refund",
        "cancel before end",
        "cancel after end",
        "stop after refund",
        "interrupt before end",
        "interrupt after end",
      ] as const
    ).map((order) => ({ reason, order })),
  );

  it.effect.each(refundCases)("R8 $reason continuation: $order", ({ reason, order }) =>
    audited((runtime) =>
      Effect.gen(function* () {
        const fixture = yield* startFixture({ reason });
        const {
          orchestrator,
          sink,
          projection,
          child,
          parentThreadId,
          task,
          runId,
          endChild,
          settle,
        } = fixture;
        const interrupts = reason === "execution_timeout" ? 1 : 0;
        if (reason === "execution_timeout") {
          yield* TestClock.adjust(timeoutMs);
          yield* claim(fixture, true);
          yield* orchestrator.startTaskTimeouts;
          yield* endChild("interrupted");
        } else {
          yield* capChild(fixture);
        }
        yield* settle(child, runId);
        yield* check(fixture, { lifecycle: paused(reason, runId), interrupts });

        yield* orchestrator.dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("race:resume"),
          threadId: parentThreadId,
          taskId: task.id,
          expectedSourceRunId: runId,
        });
        const resumed = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.at(-1)!;
        assert.notEqual(resumed.id, runId);
        const originalPause = paused(reason, runId);
        yield* check(fixture, {
          lifecycle: {
            ...active(),
            budget: originalPause.budget,
            lastPause: { ...originalPause.pause, remainingContinuations: 2 },
          },
          interrupts,
        });

        const now = yield* DateTime.now;
        const end = sink.write({
          commandId: reconcileCommandId("race:undelivered"),
          events: [
            events.runUpdated({
              id: "race:undelivered",
              runId: resumed.id,
              occurredAt: now,
              payload: { ...resumed, status: "cancelled", completedAt: now },
            }),
          ],
        });
        const interrupt = sink.write({
          events: [
            events.turnItemUpdated({
              id: "race:interrupt",
              runId: resumed.id,
              occurredAt: now,
              payload: turnItemFixture({
                id: TurnItemId.make("race:interrupt"),
                threadId: child,
                runId: resumed.id,
                nodeId: resumed.rootNodeId,
                providerThreadId: resumed.providerThreadId,
                ordinal: 1,
                status: "completed",
                title: "Interrupt requested",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "run_interrupt_request",
                message: "Run stop requested",
              }),
            }),
          ],
        });

        if (order === "cancel before end") {
          yield* cancel(fixture);
          assert.equal((yield* projection.getRun(child, resumed.id))?.status, "interrupted");
        } else {
          if (order === "interrupt before end") yield* interrupt;
          yield* end;
        }
        if (order === "interrupt after end") yield* interrupt;
        if (order === "cancel after end") yield* cancel(fixture);
        yield* settle(child, resumed.id);

        const refunded =
          order === "refund" || order === "stop after refund" || order === "cancel after end";
        if (refunded)
          yield* check(fixture, { lifecycle: paused(reason, runId, resumed.id), interrupts });
        if (order === "stop after refund") {
          yield* stopPaused(fixture);
          yield* check(fixture, {
            lifecycle: settled(
              "cancelled",
              runId,
              disposed,
              reason === "execution_timeout" ? reason : null,
            ),
            interrupts,
          });
        } else if (!refunded) {
          assert.isTrue(yield* projection.hasRunInterruptRequest(child, resumed.id));
          yield* check(fixture, {
            lifecycle:
              order === "cancel before end"
                ? settled("interrupted", resumed.id, disposed)
                : settled("cancelled", null, unsetDelivery),
            interrupts,
          });
        }
      }).pipe(Effect.provide(runtime)),
    ),
  );
});
