import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import { configTest } from "../testUtils/layers.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ResourceCleanup from "./ResourceCleanupService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import { ProviderTurnStartError } from "./turnStart/attempt.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { messageFixture, runFixture } from "./testkit/OrchestrationBuilders.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-restart:old");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-restart");
const attemptId = RunAttemptId.make("run-attempt:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");

function restartEffect(
  now: DateTime.Utc,
  sessionTransition: NonNullable<
    Extract<
      EffectOutbox.OrchestrationEffectV2["request"],
      { readonly type: "provider-turn.restart" }
    >["sessionTransition"]
  >,
): EffectOutbox.OrchestrationEffectV2 {
  const timestamp = DateTime.formatIso(now);
  return {
    id: `effect:restart:${sessionTransition.type}`,
    commandId: CommandId.make(`command:restart:${sessionTransition.type}`),
    threadId,
    request: {
      type: "provider-turn.restart",
      providerSessionId: oldSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      runId,
      sessionTransition,
    },
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly failFirstStart?: Ref.Ref<boolean>;
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly getThreadRecords?: ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly interruptAndAwaitTerminal?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interruptAndAwaitTerminal"];
  readonly failStartingRun?: ProviderTurnStartService.ProviderTurnStartServiceV2["Service"]["failStartingRun"];
  readonly getThreadAttachmentIds?: ProjectionStore.ProjectionStoreV2["Service"]["getThreadAttachmentIds"];
  readonly getRun?: ProjectionStore.ProjectionStoreV2["Service"]["getRun"];
  readonly respond?: RuntimeRequestService.RuntimeRequestServiceV2["Service"]["respond"];
}) {
  const record = (event: string) => Ref.update(input.events, (events) => [...events, event]);
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      ProviderTurnControlService.ProviderTurnControlServiceV2.of({
        interrupt: input.interrupt ?? (() => Effect.void),
        steer: input.steer ?? (() => Effect.void),
        applyModelSelection: () => Effect.void,
        applyThreadTitle: () => Effect.void,
        interruptAndAwaitTerminal: (request) =>
          input.interruptAndAwaitTerminal?.(request) ??
          record(
            request.replacementProviderSessionId === undefined
              ? "interrupt"
              : `interrupt:${request.replacementProviderSessionId}`,
          ),
      }),
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        open: () => Effect.die("unused open"),
        get: () => Effect.succeedNone,
        isLive: () => Effect.succeed(false),
        close: () => Effect.void,
        release: () => record("release"),
        detach: () => record("detach"),
        otherWorkingThreads: () => Effect.succeed([]),
        flushOutput: () => Effect.void,
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: input.failStartingRun ?? (() => Effect.void),
        start: () =>
          Effect.gen(function* () {
            yield* record("start");
            if (
              input.failFirstStart !== undefined &&
              (yield* Ref.getAndSet(input.failFirstStart, false))
            ) {
              return yield* new ProviderTurnStartError({
                runId,
                cause: "simulated first start failure",
              });
            }
          }),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({
        respond: input.respond ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
        execute: () => Effect.void,
      }),
    ),
  );
  return EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDependencies,
        Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads ?? {}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          ...(input.getThreadRecords ? { getThreadRecords: input.getThreadRecords } : {}),
          ...(input.getRun ? { getRun: input.getRun } : {}),
          ...(input.getThreadAttachmentIds
            ? { getThreadAttachmentIds: input.getThreadAttachmentIds }
            : {}),
        }),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(
          input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
        ),
      ),
    ),
  );
}

it("keeps the executor's service key stable for providers built against the original module", () => {
  assert.equal(
    EffectWorker.OrchestrationEffectExecutorV2.key,
    "hobotnica/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2",
  );
});

it.effect.each(["accepted", "declined"] as const)(
  "bounds message, run and settlement reads when a steer is %s",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const messageId = MessageId.make("message:steer");
      const effect: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.steer",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
          messageId,
        },
      };
      const message = messageFixture({
        id: messageId,
        threadId,
        runId,
        text: "Follow up",
        createdAt: now,
      });
      const run = runFixture({
        id: runId,
        threadId,
        status: "completed",
        requestedAt: now,
        completedAt: now,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        userMessageId: messageId,
      });
      const reads: unknown[] = [];
      const followUps: Array<RunId | undefined> = [];
      const layer = layerExecutorFor({
        events: yield* Ref.make<ReadonlyArray<string>>([]),
        steer: () =>
          outcome === "accepted"
            ? Effect.void
            : Effect.fail(
                new ProviderTurnControlService.ProviderTurnControlError({
                  threadId,
                  providerTurnId,
                  operation: "steer",
                  steerDeclined: true,
                }),
              ),
        threads: {
          getThreadRecords: (id, fields, filter) => {
            reads.push({ id, fields, filter });
            return Effect.succeed({
              messages: [message],
              runs: [run],
            } as unknown as OrchestrationV2ThreadProjection);
          },
          dispatch: (command) => {
            assert.equal(command.type, "message.dispatch");
            if (command.type === "message.dispatch") {
              assert.equal(command.messageId, messageId);
              followUps.push(command.steerFollowUpOfRunId);
            }
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        },
        getRun: (id, requestedRunId) => {
          reads.push({ id, requestedRunId });
          return Effect.succeed(run);
        },
        getThreadRecords: (id, fields, filter) => {
          reads.push({ id, fields, filter });
          return Effect.succeed({ runs: [run] } as unknown as OrchestrationV2ThreadProjection);
        },
      });
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2.pipe(
        Effect.provide(layer),
      );
      yield* executor.execute(effect);
      yield* executor.onSettled!(effect, "succeeded", {
        hasPendingRunFinalize: () => Effect.succeed(true),
      });
      assert.deepEqual(reads, [
        { id: threadId, fields: ["messages"], filter: { messageIds: [messageId] } },
        ...(outcome === "accepted" ? [] : [{ id: threadId, requestedRunId: runId }]),
        {
          id: threadId,
          fields: ["runs"],
          filter: {
            runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
            includeLatestExecutedRun: true,
          },
        },
      ]);
      assert.deepEqual(followUps, outcome === "accepted" ? [] : [runId]);
    }),
);

it.effect.each([
  {
    name: "dead-letters a restart after its interrupt times out on every attempt",
    transient: false,
  },
  { name: "keeps a restart retryable when settling its replacement first fails", transient: true },
])("$name", ({ transient }) =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const runStatus = yield* Ref.make<"starting" | "failed">("starting");
    const failSettlement = yield* Ref.make(transient);
    const now = yield* DateTime.now;
    const restart = restartEffect(now, { type: "detach" });
    const replacementAttemptId = RunAttemptId.make("run-attempt:replacement");
    const rootNodeId = NodeId.make("node:replacement");
    const instanceId = ProviderInstanceId.make("codex");
    const executor = layerExecutorFor({
      events,
      interruptAndAwaitTerminal: () =>
        Ref.update(events, (entries) => [...entries, "interrupt"]).pipe(
          Effect.andThen(
            new ProviderTurnControlService.ProviderTurnControlError({
              threadId,
              providerTurnId,
              operation: "restart",
              unresponsive: true,
              cause: "Provider interruption timed out.",
            }),
          ),
        ),
      getRun: () =>
        Ref.get(runStatus).pipe(
          Effect.map((status) =>
            runFixture({
              id: runId,
              threadId,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "test" },
              providerThreadId,
              userMessageId: MessageId.make("message:restart"),
              rootNodeId,
              activeAttemptId: replacementAttemptId,
              status,
              requestedAt: now,
            }),
          ),
        ),
      failStartingRun: (input) =>
        Effect.gen(function* () {
          assert.deepEqual(input, { threadId, runId, attemptId: replacementAttemptId, rootNodeId });
          if (yield* Ref.getAndSet(failSettlement, false)) {
            return yield* new ProviderTurnStartError({
              runId,
              cause: new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({ cause: null }),
              }),
            });
          }
          yield* Ref.set(runStatus, "failed");
          yield* Ref.update(events, (entries) => [...entries, "fail-replacement"]);
        }),
    });
    const layer = EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(
      Layer.provideMerge(
        Layer.merge(executor, EffectOutbox.layer.pipe(Layer.provide(SqliteTestkit.layerMemory))),
      ),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const pending = {
        id: restart.id,
        commandId: restart.commandId,
        threadId,
        request: restart.request,
      };
      const later = {
        ...pending,
        id: `${restart.id}:next`,
        request: { type: "preview.cleanup" as const },
      };
      yield* outbox.enqueue([pending, later]);
      assert.equal(yield* worker.drain(), 1);
      assert.equal(Option.getOrThrow(yield* outbox.get(restart.id)).status, "pending");
      yield* TestClock.adjust("100 millis");
      if (transient) {
        assert.equal(yield* worker.drain(), 1);
        assert.equal(Option.getOrThrow(yield* outbox.get(restart.id)).status, "pending");
        assert.equal(Option.getOrThrow(yield* outbox.get(later.id)).status, "pending");
        assert.equal(yield* Ref.get(runStatus), "starting");
        yield* TestClock.adjust("200 millis");
      }
      assert.equal(yield* worker.drain(), 2);
      yield* TestClock.adjust("1 second");
      assert.equal(yield* worker.drain(), 0);
      const failed = Option.getOrThrow(yield* outbox.get(restart.id));
      assert.equal(failed.status, "failed");
      assert.equal(failed.attemptCount, transient ? 3 : 2);
      assert.equal(yield* Ref.get(runStatus), "failed");
      assert.equal(Option.getOrThrow(yield* outbox.get(later.id)).status, "succeeded");
      assert.deepEqual(yield* Ref.get(events), [
        "interrupt",
        "interrupt",
        ...(transient ? ["interrupt"] : []),
        "fail-replacement",
      ]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  {
    name: "settles a stopped run when its adapter has already lost the native turn",
    unresponsive: false,
    dispatched: ["thread.background-work.settle"],
  },
  {
    name: "leaves the run running and flags the Stop when the provider never confirms it",
    unresponsive: true,
    dispatched: ["thread.interrupt.unresponsive"],
  },
])("$name", ({ unresponsive, dispatched }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events,
      interrupt: () =>
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "interrupt",
          providerTurnId,
          ...(unresponsive ? { unresponsive } : {}),
          cause: unresponsive ? "Timed out." : "Provider turn is not active.",
        }),
      threads: {
        dispatch: (command) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
        },
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), dispatched);
  }),
);

it.effect("does not report an answer whose last delivery attempt is interrupted", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const reported = yield* Ref.make(0);
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      respond: () => Effect.interrupt,
      threads: {
        dispatch: (command) =>
          Ref.update(reported, (count) =>
            command.type === "runtime-request.delivery.fail" ? count + 1 : count,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      },
    });
    const exit = yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      return yield* Effect.exit(
        executor.execute(
          {
            ...restartEffect(now, { type: "detach" }),
            request: {
              type: "runtime-request.respond",
              providerSessionId: oldSessionId,
              requestId: RuntimeRequestId.make("runtime-request:effect-worker-interrupted"),
              answers: { next: "Ship it" },
            },
          },
          { willRetry: false },
        ),
      );
    }).pipe(Effect.provide(layer));
    assert.isTrue(Exit.hasInterrupts(exit));
    assert.equal(yield* Ref.get(reported), 0);
  }),
);

it.effect("requeues a claim when a pre-execution worker check fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-pre-execution-failure";
    const workerId = "worker-pre-execution-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-pre-execution-failure"),
      threadId: ThreadId.make("thread:worker-pre-execution-failure"),
      request: { type: "preview.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make<
      ReadonlyArray<{
        readonly effectId: string;
        readonly workerId: string;
        readonly error: string;
        readonly delayMs: number;
      }>
    >([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "get",
            effectId,
            cause: "simulated cancellation-state read failure",
          }),
        ),
      retry: (input) =>
        Ref.update(retries, (existing) => [...existing, input]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.include(Cause.pretty(exit.cause), "simulated cancellation-state read failure");
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    const retry = (yield* Ref.get(retries))[0];
    assert.isDefined(retry);
    assert.equal(retry.effectId, effectId);
    assert.equal(retry.workerId, workerId);
    assert.equal(retry.delayMs, 0);
    assert.include(retry.error, "simulated cancellation-state read failure");
  }),
);

it.effect("clears a claim's cancellation signal when the worker stops before executing it", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-stopped-early";
    const workerId = "worker-stopped-early";
    const checking = yield* Deferred.make<void>();
    const cleared = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () =>
        Effect.succeedSome({
          id: effectId,
          commandId: CommandId.make("command:worker-stopped-early"),
          threadId: ThreadId.make("thread:worker-stopped-early"),
          request: { type: "preview.cleanup" },
          status: "running",
          attemptCount: 1,
          availableAt: now,
          leaseOwner: workerId,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
          lastError: null,
        }),
      get: () => Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never)),
      clearCancellation: (id) => Ref.update(cleared, (existing) => [...existing, id]),
      retry: () => Effect.die("an interrupted worker leaves its claim for the next process"),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Effect.die("the effect must not execute"),
      }),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const running = yield* worker.runOnce().pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(checking);
      yield* Fiber.interrupt(running);
    }).pipe(
      Effect.provide(
        EffectWorker.layerWithOptions({ workerId }).pipe(
          Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
        ),
      ),
    );
    assert.deepEqual(yield* Ref.get(cleared), [effectId]);
  }),
);

it.effect.each(["locked", "full"])(
  "keeps requeueing a failed claim while the database is %s",
  (problem) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      const effectId = "effect:worker-requeue-lock-timeout";
      const workerId = "worker-requeue-lock-timeout";
      const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
        status: "running",
        attemptCount: 1,
        availableAt: now,
        leaseOwner: workerId,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        lastError: null,
      };
      const lockedWrites = yield* Ref.make(3);
      const requeued = yield* Ref.make(false);
      const firstLockTimeout = yield* Deferred.make<void>();
      const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
        claimNext: () => Effect.succeedSome(claimedEffect),
        get: () => Effect.succeedSome(claimedEffect),
        awaitCancellation: () => Effect.never,
        clearCancellation: () => Effect.void,
        retry: () =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause:
                  problem === "full"
                    ? "SQLITE_FULL"
                    : new SqlError.SqlError({
                        reason: new SqlError.LockTimeoutError({ cause: null }),
                      }),
              });
            }
            yield* Ref.set(requeued, true);
            return true;
          }),
      });
      const layerExecutor = Layer.succeed(
        EffectWorker.OrchestrationEffectExecutorV2,
        EffectWorker.OrchestrationEffectExecutorV2.of({
          execute: () =>
            Effect.fail(
              new EffectWorker.OrchestrationEffectExecutionError({
                effectId,
                effectType: "provider-runtime.continue",
                cause: "simulated database is locked",
              }),
            ),
        }),
      );
      const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
        Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
      );

      const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
        Effect.flatMap((worker) => worker.runOnce()),
        Effect.provide(layerWorker),
        Effect.forkChild,
      );
      yield* Deferred.await(firstLockTimeout);
      yield* TestClock.adjust(Duration.millis(99));
      assert.isFalse(yield* Ref.get(requeued));
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Effect.exit(Fiber.join(workerFiber));

      assert.isTrue(yield* Ref.get(requeued));
    }),
);

it.effect.each([
  { name: "requeue", request: { type: "provider-runtime.continue", sourceRunId: runId } },
  { name: "terminalize", request: { type: "provider-turn.start", runId } },
] as const)("interrupts $name settlement retries when the worker shuts down", ({ request }) =>
  Effect.gen(function* () {
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      ...restartEffect(yield* DateTime.now, { type: "detach" }),
      request,
    };
    const settlementStarted = yield* Deferred.make<void>();
    const releaseLock = yield* Ref.make(false);
    const lockedWrite = Effect.gen(function* () {
      yield* Deferred.succeed(settlementStarted, undefined);
      // An in-flight database write can finish its own wait before noticing shutdown.
      yield* Effect.sleep(Duration.millis(1));
      if (yield* Ref.get(releaseLock)) return true;
      return yield* new EffectOutbox.EffectOutboxError({
        operation: "settlement",
        effectId: claimedEffect.id,
        cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
      });
    });
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () => Effect.fail(new EffectOutbox.EffectOutboxError({ operation: "succeed" })),
      retry: () => lockedWrite,
      fail: () => lockedWrite,
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({ execute: () => Effect.void }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const daemon = yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(settlementStarted);
    const shutdown = yield* Fiber.interrupt(daemon).pipe(
      Effect.timeoutOption(Duration.millis(100)),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.millis(100));
    const stopped = yield* Fiber.join(shutdown);
    yield* Ref.set(releaseLock, true);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.await(daemon);
    assert.isTrue(Option.isSome(stopped));
  }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-cancellation-registration-race"),
      threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
      request: { type: "preview.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => {
        cancellationArmed = true;
        return Deferred.await(signal);
      },
      get: () =>
        Effect.gen(function* () {
          if (cancellationArmed) {
            yield* Deferred.succeed(signal, undefined);
          }
          return Option.some(claimedEffect);
        }),
      clearCancellation: () => Effect.void,
      succeed: () => Ref.update(settlementCount, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
      threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-process-bound-settlement-failure"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make(0);
    const failedSettlement = yield* Deferred.make<void>();
    let failures = 2;
    const terminalErrors = yield* Ref.make<ReadonlyArray<string>>([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "succeed",
            effectId,
            cause: "simulated success settlement failure",
          }),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      fail: ({ error }) =>
        Effect.suspend(() =>
          failures-- > 0
            ? Deferred.succeed(failedSettlement, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EffectOutbox.EffectOutboxError({
                      operation: "fail",
                      effectId,
                      cause: "SQLITE_FULL",
                    }),
                  ),
                ),
              )
            : Ref.update(terminalErrors, (existing) => [...existing, error]).pipe(Effect.as(true)),
        ),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
      Effect.forkChild,
    );
    yield* Deferred.await(failedSettlement);
    yield* TestClock.adjust("300 millis");
    const exit = yield* Fiber.join(worker);
    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const terminalError = (yield* Ref.get(terminalErrors))[0];
    assert.isDefined(terminalError);
    assert.include(terminalError, "after execution started");
    assert.include(terminalError, "simulated success settlement failure");
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = layerExecutorFor({
      events,
      continueAfterRestart: true,
      threads: {
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      },
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["confirmed", "unconfirmed", "failed"] as const)(
  "a native subagent stop only repairs %s provider evidence",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        interrupt: (input) => {
          assert.equal(input.subagent?.nativeTaskId, "native-task");
          return Ref.update(events, (current) => [...current, "stop-child"]).pipe(
            Effect.andThen(
              outcome === "failed"
                ? new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    providerTurnId,
                    operation: "interrupt",
                    cause: "SDK stop failed",
                  })
                : Effect.succeed(
                    outcome === "confirmed"
                      ? {
                          status: "cancelled" as const,
                          completedAt: now,
                          result: "Stopped by Claude",
                        }
                      : undefined,
                  ),
            ),
          );
        },
        threads: {
          dispatch: (command) => {
            assert.equal(command.type, "thread.background-work.settle");
            if (command.type === "thread.background-work.settle") {
              assert.equal(command.subagent?.id, "subagent");
              assert.deepEqual(command.subagent?.outcome, {
                status: "cancelled",
                completedAt: now,
                result: "Stopped by Claude",
              });
            }
            return Ref.update(events, (current) => [...current, "settle-child"]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            );
          },
        },
      });
      const execution = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            subagent: { id: NodeId.make("subagent"), nativeTaskId: "native-task" },
          },
        });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.equal(Exit.isFailure(execution), outcome === "failed");
      assert.deepEqual(
        yield* Ref.get(events),
        outcome === "confirmed" ? ["stop-child", "settle-child"] : ["stop-child"],
      );
    }),
);

it.effect.each([3, 4])(
  "enforces process-loss count %s after 22 minutes through the executor",
  (processLossCount) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        continueAfterRestart: true,
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId: ProjectId.make("project:executor-recovery"),
                providerInstanceId: instanceId,
                archivedAt: null,
                deletedAt: null,
                lineage: { parentThreadId: null, relationshipToParent: null },
              },
              runs: [
                {
                  id: runId,
                  providerInstanceId: instanceId,
                  status: "cancelled",
                  requestedAt: DateTime.subtract(now, { minutes: 22 }),
                  completedAt: now,
                  ordinal: 1,
                },
              ],
              messages: [],
              providerTurns: [],
              runtimeRequests: [],
              turnItems: [],
              attempts: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: () =>
            Ref.update(events, (entries) => [...entries, "dispatch"]).pipe(Effect.as({} as never)),
          recoverDelegatedTask: () =>
            Ref.update(events, (entries) => [...entries, "recover-child"]),
        },
      });
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: { type: "provider-runtime.continue", sourceRunId: runId, processLossCount },
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        yield* Ref.get(events),
        processLossCount > 3 ? ["recover-child"] : ["dispatch", "recover-child"],
      );
    }),
);

it.effect("checks attachment references after a concurrent queued edit commits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "kept.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: image,
    })!;
    yield* fs.writeFile(path, new Uint8Array([1, 2, 3]));
    const validated = yield* Deferred.make<void>();
    const commit = yield* Deferred.make<void>();
    let accepted = false;
    const edit = yield* ThreadMessageIntake.dispatchCommand(
      {
        type: "queued-run.edit",
        commandId: CommandId.make("edit"),
        threadId,
        runId,
        text: "Keep this file",
        attachments: [image],
      },
      { managesProviders: true },
    ).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          dispatch: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(validated, undefined);
              yield* Deferred.await(commit);
              accepted = true;
              return { sequence: 1, storedEvents: [] };
            }),
        }),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(validated);
    const executorLayer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      getThreadAttachmentIds: () => Effect.sync(() => (accepted ? [image.id] : [])),
    }).pipe(
      Layer.provide(
        Layer.succeed(ResourceCleanup.ResourceCleanupService, {
          cleanupPreviews: () => Effect.void,
          cleanupAttachments: (ids) =>
            ids.includes(image.id) ? fs.remove(path).pipe(Effect.orDie) : Effect.void,
        }),
      ),
    );
    const cleanup = {
      ...restartEffect(yield* DateTime.now, { type: "detach" }),
      threadId,
      request: {
        type: "attachment.cleanup" as const,
        attachmentIds: [image.id],
        skipReferenced: true,
      },
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const worker = yield* executor.execute(cleanup).pipe(Effect.forkChild);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(commit, undefined);
      yield* Fiber.join(edit);
      yield* Fiber.join(worker);
      assert.isTrue(yield* fs.exists(path));
    }).pipe(Effect.provide(executorLayer));
  }).pipe(
    Effect.provide(
      configTest("attachment-edit-").pipe(
        Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
    ),
  ),
);

const layerWithExecutor = (execute: EffectWorker.OrchestrationEffectExecutorV2Shape["execute"]) =>
  EffectWorker.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        EffectOutbox.layer.pipe(Layer.provide(SqliteTestkit.layerMemory)),
        Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, { execute }),
      ),
    ),
  );

it.effect("lets Stop overtake a held steer while other work stays ordered", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const executed: string[] = [];
    const layer = layerWithExecutor((effect) =>
      Effect.gen(function* () {
        executed.push(effect.request.type);
        if (effect.request.type === "provider-turn.steer") {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }
      }),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const target = { providerSessionId: oldSessionId, providerThreadId, providerTurnId };
      const row = { commandId: CommandId.make("stop-during-steer"), threadId };
      yield* outbox.enqueue([
        {
          ...row,
          id: "steer",
          request: { type: "provider-turn.steer", ...target, messageId: MessageId.make("steer") },
        },
      ]);
      const steering = yield* worker.runOnce().pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* outbox.enqueue([
        { ...row, id: "stop", request: { type: "provider-turn.interrupt", ...target } },
        { ...row, id: "next", request: { type: "provider-turn.start", runId } },
      ]);
      assert.equal(yield* worker.drain(), 1);
      assert.deepEqual(executed, ["provider-turn.steer", "provider-turn.interrupt"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(steering);
      assert.equal(yield* worker.drain(), 1);
      assert.equal(executed.at(-1), "provider-turn.start");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps both turn slots available while limiting slow title generations", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<EffectOutbox.OrchestrationEffectRequestV2["type"]>();
    const release = yield* Deferred.make<void>();
    const layer = layerWithExecutor((effect) =>
      Queue.offer(started, effect.request.type).pipe(Effect.andThen(Deferred.await(release))),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const commandId = CommandId.make("title-starvation");
      const threads = [ThreadId.make("a"), ThreadId.make("b")];
      const effects = [
        ...threads.map((threadId) => ({
          id: `title:${threadId}`,
          commandId,
          threadId,
          request: {
            type: "thread-title.generate" as const,
            kind: { type: "regenerate" as const },
          },
        })),
        ...threads.map((threadId) => ({
          id: `turn:${threadId}`,
          commandId,
          threadId,
          request: { type: "provider-turn.start" as const, runId: RunId.make(`run:${threadId}`) },
        })),
      ];
      yield* outbox.enqueue(effects);
      yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
      assert.deepEqual((yield* Queue.takeN(started, 3)).toSorted(), [
        "provider-turn.start",
        "provider-turn.start",
        "thread-title.generate",
      ]);
      yield* Deferred.succeed(release, undefined);
      yield* Effect.forEach(effects, (effect) => outbox.awaitSettled(effect.id));
    }).pipe(Effect.scoped, Effect.provide(layer));
  }),
);
