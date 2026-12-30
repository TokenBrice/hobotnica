import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import {
  events as testEvents,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  layerTest,
  providerInstanceId,
  providerDriver,
  modelSelection,
  makeThread,
  threadCreatedEvent,
} from "./FoundationPersistence.testkit.ts";

it.layer(layerTest)("orchestration V2 foundation persistence: guards and recovery", (it) => {
  it.effect("does not publish a stale provider start after an interrupt wins", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-stale-provider-start");
      const runId = RunId.make("run:foundation-stale-provider-start");
      const attemptId = RunAttemptId.make("run-attempt:foundation-stale-provider-start");
      const thread = makeThread(threadId, now);
      const startingRun: OrchestrationV2Run = runFixture({
        id: runId,
        threadId,
        providerInstanceId,
        modelSelection,
        userMessageId: MessageId.make("message:foundation-stale-provider-start"),
        activeAttemptId: attemptId,
        status: "starting",
        queuePosition: null,
        requestedAt: now,
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent({
            id: "event:foundation-stale-provider-start:thread",
            thread,
            now,
          }),
          testEvents.runCreated({
            id: "event:foundation-stale-provider-start:run",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: startingRun,
          }),
        ],
      });

      const captureEffect = {
        id: "effect:foundation-current-capture",
        commandId: CommandId.make("command:foundation-current-capture"),
        threadId,
        request: {
          type: "run.finalize" as const,
          runId,
          scopeId: CheckpointScopeId.make("scope:foundation-current-capture"),
        },
      };
      assert.isTrue(
        (yield* eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          events: [],
          effects: [captureEffect],
        })).committed,
      );
      assert.isTrue(Option.isSome(yield* outbox.get(captureEffect.id)));
      yield* outbox.awaitAvailable;
      const staleCaptureEffect = { ...captureEffect, id: "effect:foundation-stale-capture" };

      const reachedPrecommitGap = yield* Deferred.make<void>();
      const releaseStaleStart = yield* Deferred.make<void>();
      const providerStartCount = yield* Ref.make(0);
      const staleStartFiber = yield* Effect.gen(function* () {
        yield* Deferred.succeed(reachedPrecommitGap, undefined);
        yield* Deferred.await(releaseStaleStart);
        const result = yield* eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          effects: [staleCaptureEffect],
          events: [
            testEvents.runUpdated({
              id: "event:foundation-stale-provider-start:running",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...startingRun, status: "running", startedAt: now },
            }),
          ],
        });
        if (result.committed) {
          yield* Ref.update(providerStartCount, (count) => count + 1);
        }
        return result;
      }).pipe(Effect.forkChild);

      yield* Deferred.await(reachedPrecommitGap);
      const interruptedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          testEvents.runUpdated({
            id: "event:foundation-stale-provider-start:cancelled",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: interruptedAt,
            payload: {
              ...startingRun,
              status: "cancelled",
              completedAt: interruptedAt,
            },
          }),
        ],
      });
      yield* Deferred.succeed(releaseStaleStart, undefined);

      const staleResult = yield* Fiber.join(staleStartFiber);
      assert.isFalse(staleResult.committed);
      assert.isTrue(Option.isNone(yield* outbox.get(staleCaptureEffect.id)));
      assert.deepEqual(staleResult.storedEvents, []);
      assert.equal(yield* Ref.get(providerStartCount), 0);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.runs[0]?.status, "cancelled");
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("refuses a run-current write once an unpaired interrupt request is stored", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-interrupt-guard");
      const runId = RunId.make("run:foundation-interrupt-guard");
      const attemptId = RunAttemptId.make("run-attempt:foundation-interrupt-guard");
      const requestId = TurnItemId.make("turn-item:foundation-interrupt-guard:request");
      const resultId = TurnItemId.make("turn-item:foundation-interrupt-guard:result");
      const run: OrchestrationV2Run = runFixture({
        id: runId,
        threadId,
        providerInstanceId,
        modelSelection,
        userMessageId: MessageId.make("message:foundation-interrupt-guard"),
        activeAttemptId: attemptId,
        status: "running",
        queuePosition: null,
        requestedAt: now,
        startedAt: now,
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent({
            id: "event:foundation-interrupt-guard:thread",
            thread: makeThread(threadId, now),
            now,
          }),
          testEvents.runCreated({
            id: "event:foundation-interrupt-guard:run",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: run,
          }),
        ],
      });
      const signalItem = (id: TurnItemId, type: "run_interrupt_request" | "run_interrupt_result") =>
        ({
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Interrupt",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type,
            message: "Stopped",
          },
        }) as OrchestrationV2DomainEvent;
      const completeRun = (suffix: string) =>
        eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running",
          unlessInterruptRequested: { requestId, resultId },
          events: [
            testEvents.runUpdated({
              id: `event:foundation-interrupt-guard:waiting:${suffix}`,
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...run, status: "waiting" },
            }),
          ],
        });

      yield* eventSink.write({ events: [signalItem(requestId, "run_interrupt_request")] });
      const refused = yield* completeRun("refused");
      assert.isFalse(refused.committed);
      assert.deepEqual(refused.storedEvents, []);

      yield* eventSink.write({ events: [signalItem(resultId, "run_interrupt_result")] });
      assert.isTrue((yield* completeRun("paired")).committed);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("guards post-terminal provider-thread writes by attempt and run ordinal", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-provider-thread-owner");
      const runId = RunId.make("run:foundation-provider-thread-owner");
      const attemptId = RunAttemptId.make("attempt:foundation-provider-thread-owner");
      const replacementAttemptId = RunAttemptId.make(
        "attempt:foundation-provider-thread-owner:replacement",
      );
      const rootNodeId = NodeId.make("node:foundation-provider-thread-owner");
      const providerThreadId = ProviderThreadId.make(
        "provider-thread:foundation-provider-thread-owner",
      );
      const thread = makeThread(threadId, now);
      const run: OrchestrationV2Run = runFixture({
        id: runId,
        threadId,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("message:foundation-provider-thread-owner"),
        rootNodeId,
        activeAttemptId: attemptId,
        status: "completed",
        queuePosition: null,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
      });
      const baseProviderThread = providerThreadFixture({
        id: providerThreadId,
        driver: providerDriver,
        providerInstanceId,
        appThreadId: threadId,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [] as const,
        pendingBackgroundTasks: [
          { taskId: "bg-owner", description: "sleep 20", kind: "command" as const },
        ],
        createdAt: now,
      });

      yield* eventSink.write({
        events: [
          threadCreatedEvent({
            id: "event:foundation-provider-thread-owner:thread",
            thread,
            now,
          }),
          testEvents.runCreated({
            id: "event:foundation-provider-thread-owner:run",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: run,
          }),
          testEvents.providerThreadUpdated({
            id: "event:foundation-provider-thread-owner:provider-thread",
            threadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: baseProviderThread,
          }),
        ],
      });

      const ownedClear = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: attemptId,
        expectedLastRunOrdinal: 1,
        events: [
          testEvents.providerThreadUpdated({
            id: "event:foundation-provider-thread-owner:clear",
            threadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              ...baseProviderThread,
              pendingBackgroundTasks: [],
              updatedAt: now,
            },
          }),
        ],
      });
      assert.isTrue(ownedClear.committed);
      assert.equal(ownedClear.storedEvents.length, 1);

      const afterReplacement = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          testEvents.runUpdated({
            id: "event:foundation-provider-thread-owner:replacement-attempt",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: afterReplacement,
            payload: {
              ...run,
              activeAttemptId: replacementAttemptId,
              status: "running",
            },
          }),
        ],
      });

      const supersededAttemptWrite = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: attemptId,
        expectedLastRunOrdinal: 1,
        events: [
          testEvents.providerThreadUpdated({
            id: "event:foundation-provider-thread-owner:superseded-attempt",
            threadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: afterReplacement,
            payload: {
              ...baseProviderThread,
              status: "active",
              pendingBackgroundTasks: [
                {
                  taskId: "bg-superseded",
                  description: "should not land",
                  kind: "command" as const,
                },
              ],
              updatedAt: afterReplacement,
            },
          }),
        ],
      });
      assert.isFalse(supersededAttemptWrite.committed);
      assert.deepEqual(supersededAttemptWrite.storedEvents, []);

      yield* eventSink.write({
        events: [
          testEvents.runUpdated({
            id: "event:foundation-provider-thread-owner:replacement-completed",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: afterReplacement,
            payload: {
              ...run,
              activeAttemptId: replacementAttemptId,
            },
          }),
          testEvents.providerThreadUpdated({
            id: "event:foundation-provider-thread-owner:newer-run",
            threadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: afterReplacement,
            payload: {
              ...baseProviderThread,
              lastRunOrdinal: 2,
              status: "active",
              pendingBackgroundTasks: [],
              updatedAt: afterReplacement,
            },
          }),
        ],
      });

      const staleOrdinalWrite = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: replacementAttemptId,
        expectedLastRunOrdinal: 1,
        events: [
          testEvents.providerThreadUpdated({
            id: "event:foundation-provider-thread-owner:stale-ordinal",
            threadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: afterReplacement,
            payload: baseProviderThread,
          }),
        ],
      });
      assert.isFalse(staleOrdinalWrite.committed);
      assert.deepEqual(staleOrdinalWrite.storedEvents, []);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      assert.isDefined(providerThread);
      assert.equal(providerThread?.lastRunOrdinal, 2);
      assert.equal(providerThread?.status, "active");
      assert.deepEqual(providerThread?.pendingBackgroundTasks ?? [], []);
    }),
  );

  it.effect(
    "persists shutdown continuation intent through the real event sink without domain events",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:shutdown-prepare");
        const runId = RunId.make("run:shutdown-prepare");
        const providerThreadId = ProviderThreadId.make("provider-thread:shutdown-prepare");
        const sessionId = ProviderSessionId.make("session:shutdown-prepare");
        const attemptId = RunAttemptId.make("attempt:shutdown-prepare");
        const projection = {
          thread: makeThread(threadId, now),
          runs: [
            {
              id: runId,
              ordinal: 1,
              status: "running",
              providerInstanceId,
              providerThreadId,
              activeAttemptId: attemptId,
            },
          ],
          providerThreads: [
            {
              id: providerThreadId,
              appThreadId: threadId,
              ownerNodeId: null,
              driver: "codex",
              providerInstanceId,
              providerSessionId: sessionId,
              status: "active",
              nativeThreadRef: {
                driver: "codex",
                nativeId: "saved-native-thread",
                strength: "strong",
              },
            },
          ],
          providerSessions: [
            { id: sessionId, driver: "codex", providerInstanceId, status: "running" },
          ],
          providerTurns: [{ providerThreadId, runAttemptId: attemptId, status: "running" }],
          runtimeRequests: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const recovery = yield* ProviderRuntimeRecovery.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getRecoveryThreadIds: () => Effect.succeed([threadId]),
                getRuntimeRecoveryProjection: () => Effect.succeed(projection),
              }),
              Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
            ),
          ),
        );
        yield* recovery.prepareForShutdown;
        yield* recovery.prepareForShutdown;
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-prepare:${runId}`),
        );
        assert.lengthOf(effects, 1);
        assert.equal(effects[0]?.status, "pending");
        assert.deepEqual(effects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: runId,
          processLossCount: 0,
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-runtime.continue"],
          reason: "fixture complete",
        });
      }),
  );

  it.effect("leaves restart continuation pending until normal worker claims are enabled", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:activation-restart");
      const commandId = CommandId.make("command:activation-restart");
      yield* outbox.enqueue([
        {
          id: "effect:activation-a-restart",
          commandId,
          threadId,
          request: { type: "provider-runtime.continue", sourceRunId: RunId.make("run:activation") },
        },
        {
          id: "effect:activation-b-cleanup",
          commandId,
          threadId,
          request: { type: "preview.cleanup" },
        },
      ]);
      const cleanup = yield* outbox.claimNext({
        workerId: "recovery",
        excludeRestartContinuations: true,
      });
      assert.isTrue(Option.isSome(cleanup));
      if (Option.isSome(cleanup)) {
        assert.equal(cleanup.value.request.type, "preview.cleanup");
        yield* outbox.succeed({ effectId: cleanup.value.id, workerId: "recovery" });
      }
      assert.isTrue(
        Option.isNone(
          yield* outbox.claimNext({
            workerId: "recovery",
            excludeRestartContinuations: true,
          }),
        ),
      );
      const pending = yield* outbox.get("effect:activation-a-restart");
      assert.isTrue(Option.isSome(pending));
      if (Option.isSome(pending)) assert.equal(pending.value.status, "pending");
      const resumed = yield* outbox.claimNext({ workerId: "activated" });
      assert.isTrue(Option.isSome(resumed));
      if (Option.isSome(resumed)) {
        assert.equal(resumed.value.request.type, "provider-runtime.continue");
        yield* outbox.succeed({ effectId: resumed.value.id, workerId: "activated" });
      }
    }),
  );

  it.effect.each([
    { type: "preview.cleanup" },
    { type: "provider-runtime.continue", sourceRunId: RunId.make("run:restart-replay") },
  ] as const)(
    "retires live provider effects and requeues $type after process loss",
    (replayRequest) =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const commandId = CommandId.make(
          `command:foundation-reclaim-running:${replayRequest.type}`,
        );
        yield* outbox.enqueue([
          {
            id: `effect:a-foundation-cancel-provider-turn:${replayRequest.type}`,
            commandId,
            threadId: ThreadId.make(`thread:foundation-reclaim-running:${replayRequest.type}`),
            request: {
              type: "provider-turn.start",
              runId: RunId.make(`run:foundation-reclaim-running:${replayRequest.type}`),
            },
          },
          {
            id: `effect:b-foundation-requeue-cleanup:${replayRequest.type}`,
            commandId,
            threadId: ThreadId.make(`thread:foundation-reclaim-cleanup:${replayRequest.type}`),
            request: replayRequest,
          },
        ]);
        assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
        assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss(), {
          cancelled: 1,
          requeued: 1,
        });
        const cancelled = yield* outbox.get(
          `effect:a-foundation-cancel-provider-turn:${replayRequest.type}`,
        );
        assert.isTrue(Option.isSome(cancelled));
        if (Option.isSome(cancelled)) assert.equal(cancelled.value.status, "cancelled");

        const reclaimed = yield* outbox.claimNext({
          workerId: "recovery-worker",
        });
        assert.isTrue(Option.isSome(reclaimed));
        if (Option.isSome(reclaimed)) {
          assert.equal(reclaimed.value.request.type, replayRequest.type);
          assert.equal(reclaimed.value.attemptCount, 2);
          yield* outbox.succeed({ effectId: reclaimed.value.id, workerId: "recovery-worker" });
        }
      }),
  );

  it.effect("atomically cancels stale runs and their process-bound effects", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-process-loss");
      const runId = RunId.make("run:foundation-process-loss");
      const commandId = CommandId.make("command:foundation-process-loss");
      const thread = makeThread(threadId, now);
      yield* eventSink.commitCommand({
        commandId,
        threadId,
        commandType: "foundation.process-loss",
        acceptedAt: now,
        events: [
          threadCreatedEvent({ id: "event:foundation-process-loss:thread", thread, now }),
          testEvents.runCreated({
            id: "event:foundation-process-loss:run",
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: runFixture({
              id: runId,
              threadId,
              providerInstanceId,
              modelSelection,
              userMessageId: MessageId.make("message:foundation-process-loss"),
              status: "starting",
              queuePosition: null,
              requestedAt: now,
            }),
          }),
        ],
        effects: [
          {
            id: "effect:foundation-process-loss",
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId },
          },
        ],
      });
      assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));

      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(ServerSettings.layerTest()),
        Effect.provideService(
          EffectWorker.OrchestrationEffectWorkerV2,
          EffectWorker.OrchestrationEffectWorkerV2.of({
            awaitWork: Effect.void,
            runOnce: () => Effect.succeed(false),
            nextClaimableAt: () => Effect.succeedNone,
            drain: () => Effect.succeed(0),
          }),
        ),
      );
      const first = yield* recovery.recover;
      assert.equal(first.terminalizedRuns, 1);
      assert.equal(first.retiredEffects, 1);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.runs[0]?.status, "cancelled");
      const effect = yield* outbox.get("effect:foundation-process-loss");
      assert.isTrue(Option.isSome(effect));
      if (Option.isSome(effect)) assert.equal(effect.value.status, "cancelled");

      const second = yield* recovery.recover;
      assert.equal(second.terminalizedRuns, 0);
      assert.equal(second.retiredEffects, 0);
    }),
  );

  it.effect("settles a native subagent's child thread when its provider process is gone", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("thread:foundation-native-subagent-parent");
      const childId = ThreadId.make("thread:foundation-native-subagent-child");
      const runId = RunId.make("run:foundation-native-subagent");
      const subagentId = NodeId.make("node:foundation-native-subagent");
      const childRootId = NodeId.make("node:foundation-native-subagent-child-root");
      const parent = makeThread(parentId, now);
      const child: OrchestrationV2AppThread = {
        ...makeThread(childId, now),
        createdBy: "agent",
        creationSource: "provider",
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "subagent",
          rootThreadId: parentId,
        },
        forkedFrom: { type: "node", nodeId: subagentId },
      };
      const node = (input: {
        readonly id: NodeId;
        readonly threadId: ThreadId;
        readonly runId: RunId | null;
        readonly kind: "root_turn" | "subagent";
      }) => ({
        ...input,
        parentNodeId: null,
        rootNodeId: input.id,
        status: "running" as const,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      });
      yield* eventSink.commitCommand({
        commandId: CommandId.make("command:foundation-native-subagent"),
        threadId: parentId,
        commandType: "foundation.native-subagent",
        acceptedAt: now,
        events: [
          threadCreatedEvent({
            id: "event:foundation-native-subagent:parent",
            thread: parent,
            now,
          }),
          threadCreatedEvent({ id: "event:foundation-native-subagent:child", thread: child, now }),
          testEvents.runCreated({
            id: "event:foundation-native-subagent:run",
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: runFixture({
              id: runId,
              threadId: parentId,
              providerInstanceId,
              modelSelection,
              userMessageId: MessageId.make("message:foundation-native-subagent"),
              status: "completed",
              queuePosition: null,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
            }),
          }),
          testEvents.nodeUpdated({
            id: "event:foundation-native-subagent:subagent-node",
            threadId: parentId,
            runId,
            nodeId: subagentId,
            occurredAt: now,
            payload: node({ id: subagentId, threadId: parentId, runId, kind: "subagent" }),
          }),
          testEvents.nodeUpdated({
            id: "event:foundation-native-subagent:child-root",
            threadId: childId,
            nodeId: childRootId,
            occurredAt: now,
            payload: node({ id: childRootId, threadId: childId, runId: null, kind: "root_turn" }),
          }),
          testEvents.turnItemUpdated({
            id: "event:foundation-native-subagent:child-progress",
            nodeId: childRootId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make("item:foundation-native-subagent:progress"),
              threadId: childId,
              runId: null,
              nodeId: childRootId,
              ordinal: 101,
              type: "reasoning",
              status: "running",
              title: "Thinking",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              text: "Checking the diff.",
              streaming: true,
            }),
          }),
          testEvents.subagentUpdated({
            id: "event:foundation-native-subagent:subagent",
            runId,
            nodeId: subagentId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: subagentFixture({
              id: subagentId,
              threadId: parentId,
              runId,
              parentNodeId: subagentId,
              origin: "provider_native",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              childThreadId: childId,
              prompt: "Audit the adapters",
              status: "running",
              startedAt: now,
              updatedAt: now,
            }),
          }),
          testEvents.turnItemUpdated({
            id: "event:foundation-native-subagent:item",
            runId,
            nodeId: subagentId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make("item:foundation-native-subagent"),
              threadId: parentId,
              runId,
              nodeId: subagentId,
              ordinal: 1,
              type: "subagent",
              status: "interrupted",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              subagentId,
              origin: "provider_native",
              driver: providerDriver,
              providerInstanceId,
              childThreadId: childId,
              prompt: "Audit the adapters",
              result: null,
            }),
          }),
        ],
        effects: [],
      });

      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(ServerSettings.layerTest()),
        Effect.provideService(
          EffectWorker.OrchestrationEffectWorkerV2,
          EffectWorker.OrchestrationEffectWorkerV2.of({
            awaitWork: Effect.void,
            runOnce: () => Effect.succeed(false),
            nextClaimableAt: () => Effect.succeedNone,
            drain: () => Effect.succeed(0),
          }),
        ),
      );
      assert.include(yield* projectionStore.getRecoveryThreadIds("runtime"), childId);
      yield* recovery.recover;

      const parentProjection = yield* projectionStore.getThreadProjection(parentId);
      assert.equal(parentProjection.subagents[0]?.status, "cancelled");
      assert.equal(
        parentProjection.nodes.find((node) => node.id === subagentId)?.status,
        "cancelled",
      );
      const childProjection = yield* projectionStore.getThreadProjection(childId);
      const childRoot = childProjection.nodes.find((candidate) => candidate.id === childRootId);
      assert.equal(childRoot?.status, "cancelled");
      assert.isNotNull(childRoot?.completedAt ?? null);
      const progress = childProjection.turnItems.find((item) => item.type === "reasoning");
      assert.equal(progress?.status, "cancelled");
      assert.isFalse(progress?.type === "reasoning" && progress.streaming);
      assert.isNotNull(progress?.completedAt ?? null);
      assert.notInclude(yield* projectionStore.getRecoveryThreadIds("runtime"), childId);
    }),
  );

  it.effect("allocates collision-free positions beyond 100 items and rebuilds equivalently", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-many-items");
      const runId = RunId.make("run:foundation-many-items");
      const providerThreadId = ProviderThreadId.make("provider-thread:foundation-many-items");
      const thread = makeThread(threadId, now);
      const providerThreadEvent = {
        id: EventId.make("event:foundation-many-items:provider-thread"),
        type: "provider-thread.updated" as const,
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: providerThreadFixture({
          id: providerThreadId,
          driver: providerDriver,
          providerInstanceId,
          appThreadId: threadId,
          status: "active" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          createdAt: now,
        }),
      } satisfies OrchestrationV2DomainEvent;
      const runEvent = {
        id: EventId.make("event:foundation-many-items:run"),
        type: "run.created" as const,
        threadId,
        runId,
        providerInstanceId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make("message:foundation-many-items"),
          status: "completed" as const,
          queuePosition: null,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      } satisfies OrchestrationV2DomainEvent;
      const items = Array.from({ length: 151 }, (_, index) =>
        turnItemFixture({
          id: TurnItemId.make(`turn-item:foundation-many-items:${index}`),
          threadId,
          runId,
          nodeId: null,
          ordinal: index % 3,
          status: "completed" as const,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "dynamic_tool" as const,
          toolName: `tool-${index}`,
          input: { index },
          output: { completed: true },
        }),
      );
      const itemEvents = items.map(
        (item, index) =>
          ({
            id: EventId.make(`event:foundation-many-items:item:${index}`),
            type: "turn-item.updated",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: item,
          }) satisfies OrchestrationV2DomainEvent,
      );

      yield* eventSink.write({
        events: [
          threadCreatedEvent({ id: "event:foundation-many-items:thread", thread, now }),
          providerThreadEvent,
          runEvent,
          ...itemEvents,
        ],
      });
      const beforeUpdate = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(beforeUpdate.thread.activeProviderThreadId, providerThreadId);
      const ordinals = beforeUpdate.turnItems.map((item) => item.ordinal);
      assert.lengthOf(ordinals, 151);
      assert.equal(new Set(ordinals).size, 151);
      assert.isTrue(ordinals.every((ordinal) => ordinal > 1_000_000));
      assert.isTrue(
        ordinals.every((ordinal, index) => index === 0 || ordinal > ordinals[index - 1]!),
      );

      yield* eventSink.write({
        events: [
          testEvents.turnItemUpdated({
            id: "event:foundation-many-items:update",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: { ...items[0]!, ordinal: 99_999_999, title: "Updated" },
          }),
        ],
      });
      const afterUpdate = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(afterUpdate.turnItems[0]?.ordinal, ordinals[0]);
      assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
      assert.equal((yield* maintenance.verify).valid, true);

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = '{}'
        WHERE turn_item_id = ${items[75]!.id}
      `;
      const broken = yield* maintenance.verify;
      assert.isFalse(broken.valid);
      assert.deepEqual(broken.unreadableThreadIds, [threadId]);

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET extended_search_text = 'stale index payload'
        WHERE turn_item_id = ${items[75]!.id}
      `;
      const staleIndex = sql`
        SELECT rowid FROM orchestration_v2_turn_item_search
        WHERE orchestration_v2_turn_item_search MATCH '"stale index payload"'
      `;
      assert.lengthOf(yield* staleIndex, 1);
      const rebuilt = yield* maintenance.rebuild;
      assert.deepEqual(yield* staleIndex, []);
      assert.isTrue(rebuilt.valid);
      assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 151);
      assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
    }),
  );
});
