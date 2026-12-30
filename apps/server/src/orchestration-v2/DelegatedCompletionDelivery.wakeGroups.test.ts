import * as EffectOutbox from "./EffectOutbox.ts";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  RunId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as EventSink from "./EventSink.ts";
import * as WakeGroups from "./WakeGroups.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import type { OrchestratorV2Shape } from "./Orchestrator.ts";
import {
  commands,
  events as testEvents,
  messageFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import {
  driver,
  modelSelection,
  reconcileCommandId,
  runEvent,
  setupWithWorkspace,
  makeDelegatedCompletionDeliveryTest,
} from "./DelegatedCompletionDelivery.testkit.ts";

const { layerTest, layerTestFreshMigrations } = makeDelegatedCompletionDeliveryTest();

describe("ad hoc wake groups and execution timeouts", () => {
  const setup = setupWithWorkspace();

  it.effect.each(["admission", "settlement"] as const)(
    "serializes last settlement with %s first",
    (first) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          projection,
          parentThreadId,
          parentRunId,
          request,
          delegate,
          setChildRun,
          settle,
          group,
        } = yield* setup;
        const member = yield* delegate(request("first"));
        const child = member.childThreadId!;
        const runId = yield* setChildRun(child, "completed");
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();
        const withLock = executor.withLock;
        let lockRequests = 0;
        const observeLock: typeof withLock = (key, effect) => {
          if (key !== parentThreadId) return withLock(key, effect);
          return Effect.suspend(() => {
            lockRequests += 1;
            return lockRequests === 1
              ? withLock(
                  key,
                  Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(effect),
                  ),
                )
              : Deferred.succeed(secondEntered, undefined).pipe(
                  Effect.andThen(withLock(key, effect)),
                );
          });
        };
        const spy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
        const admit = orchestrator.dispatch(request("second")).pipe(Effect.exit);
        const finish = settle(child, runId).pipe(Effect.exit);
        yield* Effect.gen(function* () {
          const winner = yield* (
            first === "admission" ? Effect.asVoid(admit) : Effect.asVoid(finish)
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(entered);
          const loser = yield* (
            first === "admission" ? Effect.asVoid(finish) : Effect.asVoid(admit)
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(secondEntered);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(winner);
          yield* Fiber.join(loser);
        }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
        if (first === "admission") {
          const row = yield* group;
          assert.equal(row?.state, "open");
          assert.equal(row?.member_count, 2);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const second = parent.subagents.find(
            (task) => task.wakeGroup === "Batch" && task.id !== member.id,
          )!;
          yield* settle(
            second.childThreadId!,
            yield* setChildRun(second.childThreadId!, "completed"),
          );
        } else {
          assert.equal((yield* group)?.member_count, 1);
          const rejected = yield* orchestrator.dispatch(request("after-close")).pipe(Effect.flip);
          assert.propertyVal(rejected, "cause", WakeGroups.wakeGroupAdmissionError);
        }
        const row = yield* group;
        assert.equal(row?.state, "settled_notice_owed");
        const reservation = (yield* projection.getRun(parentThreadId, parentRunId))
          ?.delegatedCompletion?.delivery;
        assert.equal(reservation?.waveNotice?.id, row?.settled_notice_id);
        assert.include(reservation?.waveNotice?.text, member.id);
        const replay = yield* orchestrator.replayDelegatedTaskRequest(
          parentThreadId,
          request("first").commandId,
        );
        assert.isTrue(replay?.replayed);
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(
          (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion?.delivery,
          reservation,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caps membership and keeps stopped groups closed across recovery", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        groups,
        group,
        parentThreadId,
        request,
        setChildRun,
        settle,
        delegate,
      } = yield* setup;
      const tasks = yield* Effect.forEach(
        Array.from({ length: WakeGroups.MAX_WAKE_GROUP_MEMBERS }, (_, index) => index),
        (index) => delegate(request(`member-${index}`)),
      );
      const overflow = yield* orchestrator.dispatch(request("overflow")).pipe(Effect.flip);
      assert.propertyVal(overflow, "cause", WakeGroups.wakeGroupAdmissionError);
      assert.equal((yield* group)?.member_count, WakeGroups.MAX_WAKE_GROUP_MEMBERS);
      assert.isTrue(yield* groups.hasOutstandingWakeGroup(parentThreadId));
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:group:stop"),
        threadId: parentThreadId,
      });
      const first = tasks[0]!.childThreadId!;
      yield* settle(first, yield* setChildRun(first, "completed"));
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* group)?.state, "disposed");
      assert.isFalse(yield* groups.hasOutstandingWakeGroup(parentThreadId));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["live settlement", "startup recovery"] as const)(
    "settles a rolled-back last group member once through %s",
    (mode) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          projection,
          parentThreadId,
          parentRunId,
          group,
          request,
          delegate,
          setChildRun,
          settle,
        } = yield* setup;
        const first = (yield* delegate(request("finished-first"))).childThreadId!;
        const last = yield* delegate(request("rolled-back-last"));
        yield* settle(first, yield* setChildRun(first, "completed"));
        assert.equal((yield* group)?.state, "open");
        const child = last.childThreadId!;
        const runId = yield* setChildRun(child, "rolled_back");
        if (mode === "live settlement") yield* settle(child, runId);
        else yield* orchestrator.recoverDelegatedTasks;
        const owner = yield* projection.getRun(parentThreadId, parentRunId);
        const notice = owner?.delegatedCompletion?.delivery?.waveNotice;
        assert.equal(notice?.wakeGroup, "Batch");
        assert.include(notice?.text, '"status":"interrupted"');
        assert.include(notice?.text, last.id);
        assert.equal((yield* group)?.state, "settled_notice_owed");
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* projection.getRun(parentThreadId, parentRunId);
        assert.deepEqual(recovered?.delegatedCompletion, owner?.delegatedCompletion);
        assert.deepEqual(recovered?.delegatedCompletion?.pendingWaveNotices, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["open", "settled_notice_owed"] as const)(
    "plain run interrupt disposes a %s nested group and releases its owner",
    (state) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          projection,
          parentThreadId,
          groups,
          request,
          delegate,
          setChildRun,
          settle,
        } = yield* setup;
        const owner = yield* delegate(request("interrupted-owner", "Outer"));
        const ownerThreadId = owner.childThreadId!;
        const ownerRunId = yield* setChildRun(ownerThreadId, "running");
        const ownerRun = (yield* projection.getRun(ownerThreadId, ownerRunId))!;
        const member = yield* delegate({
          ...request("nested-member"),
          parentThreadId: ownerThreadId,
          parentRunId: ownerRunId,
          parentNodeId: ownerRun.rootNodeId!,
        });
        const child = member.childThreadId!;
        if (state === "settled_notice_owed")
          yield* settle(child, yield* setChildRun(child, "completed"));
        const group = groups.get(ownerThreadId, ownerRunId, "Batch");
        assert.equal((yield* group)?.state, state);

        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:interrupt:nested-group-owner"),
          threadId: ownerThreadId,
          runId: ownerRunId,
        });
        assert.equal((yield* group)?.state, "disposed");
        assert.isFalse(yield* groups.hasOutstandingWakeGroup(ownerThreadId));
        if (state === "open") yield* settle(child, yield* setChildRun(child, "completed"));
        yield* settle(ownerThreadId, ownerRunId);
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal((yield* group)?.state, "disposed");
        const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
        assert.equal(subagents.find((row) => row.id === owner.id)?.status, "interrupted");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles a cancelled queued aggregate wake and advances to the next group", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        projection,
        parentThreadId,
        parentRunId,
        group,
        groups,
        request,
        delegate,
        setChildRun,
        settle,
      } = yield* setup;
      const first = (yield* delegate(request("queued-aggregate"))).childThreadId!;
      const second = (yield* delegate(request("next-aggregate", "Next"))).childThreadId!;
      yield* settle(first, yield* setChildRun(first, "completed"));
      yield* settle(second, yield* setChildRun(second, "completed"));
      const reservation = (yield* projection.getRun(parentThreadId, parentRunId))!
        .delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:aggregate:queue"),
          threadId: parentThreadId,
          messageId: reservation.messageId,
          text: reservation.waveNotice!.text,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId, generation: reservation.generation, taskIds: [] },
        }),
      );
      const { runs } = yield* orchestrator.getThreadRecords(parentThreadId, ["runs"]);
      const queued = runs.find((run) => run.userMessageId === reservation.messageId)!;
      assert.equal(queued.status, "queued");
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("command:aggregate:cancel"),
        threadId: parentThreadId,
        runId: queued.id,
      });
      assert.equal((yield* group)?.state, "disposed");
      yield* orchestrator.recoverDelegatedTask(parentThreadId, { completedRunId: queued.id });
      yield* orchestrator.recoverDelegatedTasks;
      const next = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion;
      assert.equal(next?.disposition, "open");
      assert.equal(next?.delivery?.waveNotice?.wakeGroup, "Next");
      assert.deepEqual(next?.pendingWaveNotices, []);
      assert.equal(
        (yield* groups.get(parentThreadId, parentRunId, "Next"))?.state,
        "settled_notice_owed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers one reservation and allows the same group name on a new run", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        projection,
        groups,
        group,
        parentThreadId,
        parentRunId,
        request,
        delegate,
        setChildRun,
        settle,
      } = yield* setup;
      const member = yield* delegate(request("original"));
      const child = member.childThreadId!;
      yield* settle(child, yield* setChildRun(child, "completed"));
      const run = (yield* projection.getRun(parentThreadId, parentRunId))!;
      const reservation = run.delegatedCompletion!.delivery!;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:group:deliver"),
          threadId: parentThreadId,
          messageId: reservation.messageId,
          text: reservation.waveNotice!.text,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId, generation: reservation.generation, taskIds: [] },
        }),
      );
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("command:group:accept"),
        threadId: parentThreadId,
        messageId: reservation.messageId,
      });
      assert.equal((yield* group)?.state, "settled_delivered");
      assert.isFalse(yield* groups.hasOutstandingWakeGroup(parentThreadId));
      yield* orchestrator.recoverDelegatedTasks;
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(
        parent.messages.filter((message) => message.id === reservation.messageId).length,
        1,
      );
      assert.isNull(parent.runs.find((row) => row.id === run.id)?.delegatedCompletion?.delivery);
      const nextRun = parent.runs.find((row) => row.userMessageId === reservation.messageId)!;
      yield* sink.write({
        events: [
          testEvents.runUpdated({
            id: "event:new-group-owner",
            threadId: parentThreadId,
            runId: nextRun.id,
            occurredAt: yield* DateTime.now,
            payload: { ...nextRun, status: "running" },
          }),
        ],
      });
      yield* delegate({
        ...request("reused"),
        parentRunId: nextRun.id,
        parentNodeId: nextRun.rootNodeId!,
      });
      assert.equal((yield* groups.get(parentThreadId, nextRun.id, "Batch"))?.state, "open");
      assert.equal((yield* group)?.state, "settled_delivered");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("owes an accepted group notice again when the provider dropped it unread", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        projection,
        groups,
        group,
        parentThreadId,
        parentRunId,
        parentNodeId,
        request,
        delegate,
        setChildRun,
        settle,
      } = yield* setup;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const member = yield* delegate(request("dropped"));
      const child = member.childThreadId!;
      yield* settle(child, yield* setChildRun(child, "completed"));
      const cohort = projection
        .getRun(parentThreadId, parentRunId)
        .pipe(Effect.map((run) => run!.delegatedCompletion!));
      const first = (yield* cohort).delivery!;
      const itemId = IdAllocator.derive.userTurnItem({ messageId: first.messageId });
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          testEvents.messageUpdated({
            id: "event:dropped-group:message",
            runId: parentRunId,
            occurredAt: now,
            payload: messageFixture({
              id: first.messageId,
              threadId: parentThreadId,
              runId: parentRunId,
              text: first.waveNotice!.text,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              delegatedCompletion: {
                parentRunId,
                generation: first.generation,
                taskIds: [],
                waveNoticeId: first.waveNotice!.id,
              },
            }),
          }),
          testEvents.turnItemUpdated({
            id: "event:dropped-group:item",
            runId: parentRunId,
            occurredAt: now,
            payload: turnItemFixture({
              id: itemId,
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: parentNodeId,
              ordinal: 1,
              status: "pending",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "notification",
              source: { kind: "delegated_task", taskIds: [] },
              outcome: "unknown",
              summary: "Wake group Batch settled",
            }),
          }),
        ],
      });
      const accept = (name: string) =>
        orchestrator.dispatch({
          type: "notification.delivery.accept",
          commandId: CommandId.make(`command:dropped-group:${name}`),
          threadId: parentThreadId,
          messageId: first.messageId,
        });
      yield* accept("first");
      assert.equal((yield* group)?.state, "settled_delivered");
      assert.isNull((yield* cohort).delivery);

      yield* recovery.reconcile("startup");
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;
      const second = (yield* cohort).delivery!;
      assert.deepEqual(second, { ...first, generation: first.generation + 1 });
      assert.deepEqual((yield* cohort).pendingWaveNotices, []);
      // The group holds this thread's own result until the notice is delivered.
      assert.equal((yield* group)?.state, "settled_notice_owed");
      assert.isTrue(yield* groups.hasOutstandingWakeGroup(parentThreadId));
      const dropped = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(dropped.turnItems.find((row) => row.id === itemId)?.status, "interrupted");

      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:dropped-group:again"),
          threadId: parentThreadId,
          messageId: second.messageId,
          text: "",
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId, generation: second.generation, taskIds: [] },
        }),
      );
      const resent = (yield* orchestrator.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.id === first.messageId,
      );
      assert.deepEqual(
        resent.map((message) => message.text),
        [first.waveNotice!.text],
      );
      assert.notEqual(resent[0]?.runId, parentRunId);
      yield* accept("second");
      assert.equal((yield* group)?.state, "settled_delivered");
      yield* orchestrator.recoverDelegatedTasks;
      assert.isNull((yield* cohort).delivery);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts a task cancellation in the barrier while preserving the aggregate wake", () =>
    Effect.gen(function* () {
      const { orchestrator, parentThreadId, request, delegate, setChildRun, settle, group } =
        yield* setup;
      const cancelled = yield* delegate(request("cancel"));
      const survivor = yield* delegate(request("survivor"));
      const child = cancelled.childThreadId!;
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: cancelled.id,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("command:group:cancel-one"),
          threadId: child,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      yield* settle(child, yield* setChildRun(child, "interrupted"));
      const first = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === cancelled.id,
      );
      assert.equal(first?.completionDelivery?.state, "disposed");
      assert.equal((yield* group)?.state, "open");
      const next = survivor.childThreadId!;
      yield* settle(next, yield* setChildRun(next, "completed"));
      assert.equal((yield* group)?.state, "settled_notice_owed");
      const notice = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]
        ?.delegatedCompletion?.delivery?.waveNotice;
      assert.include(notice?.text, cancelled.id);
      assert.include(notice?.text, survivor.id);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops the timer during worktree finalization and waits to settle the group", () =>
    Effect.gen(function* () {
      const { orchestrator, sink, timeouts, request, delegate, setChildRun, settle, group } =
        yield* setup;
      const member = yield* delegate(request("worktree", "Batch", 1000));
      const child = member.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      yield* TestClock.adjust(100);
      yield* setChildRun(child, "completed");
      const { runs, nodes } = yield* orchestrator.getThreadRecords(child, ["runs", "nodes"]);
      const run = runs[0]!;
      const now = yield* DateTime.now;
      const effectId = `effect:run.finalize:${runId}`;
      yield* sink.writeWithEffects({
        commandId: reconcileCommandId("worktree-finalization"),
        events: [
          testEvents.runUpdated({
            id: "event:worktree-finalization",
            threadId: child,
            runId,
            occurredAt: now,
            payload: {
              ...run,
              workspacePreparation: { type: "worktree", baseRef: "main" },
            },
          }),
        ],
        effects: [
          {
            id: effectId,
            commandId: CommandId.make("command:worktree-finalization"),
            threadId: child,
            request: {
              type: "run.finalize",
              runId,
              scopeId: nodes.find((node) => node.checkpointScopeId !== null)!.checkpointScopeId!,
            },
          },
        ],
      });
      yield* settle(child, runId);
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.equal((yield* group)?.state, "open");
      yield* sink.write({
        events: [
          {
            type: "run.workspace-artifact.updated",
            id: EventId.make("event:worktree-finalized"),
            threadId: child,
            runId,
            occurredAt: now,
            payload: {
              runId,
              workspace: { status: "unavailable", reason: "Test finalization completed." },
            },
          },
        ],
      });
      yield* settle(child, runId);
      assert.equal((yield* group)?.state, "settled_notice_owed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "finishes a committed timeout claim during recovery and reserves one group notice",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          parentThreadId,
          parentRunId,
          projection,
          timeouts,
          group,
          request,
          delegate,
          setChildRun,
        } = yield* setup;
        const task = yield* delegate(request("timed", "Batch", 1_000));
        assert.deepEqual(yield* timeouts.deadlines, []);
        const child = task.childThreadId!;
        yield* setChildRun(child, "running");
        const [deadline] = yield* timeouts.deadlines;
        assert.isDefined(deadline);
        yield* TestClock.adjust(999);
        assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* TestClock.adjust(1);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* setChildRun(child, "completed");
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal((yield* group)?.state, "open");
        yield* orchestrator.startTaskTimeouts;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const finished = parent.subagents.find((row) => row.id === task.id);
        assert.equal(finished?.status, "cancelled");
        assert.equal(finished?.cancellationReason, "execution_timeout");
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.equal((yield* group)?.state, "settled_notice_owed");
        const notice = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion
          ?.delivery?.waveNotice;
        assert.include(notice?.text, '"cancellationReason":"execution_timeout"');
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles the claimed attempt without interrupting a replacement run", () =>
    Effect.gen(function* () {
      const { orchestrator, projection, timeouts, parentThreadId, request, delegate, setChildRun } =
        yield* setup;
      const task = yield* delegate(request("replaced", "Batch", 1_000));
      const child = task.childThreadId!;
      const original = yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      const messageId = MessageId.make("message:replacement-after-timeout");
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:replacement-after-timeout"),
          threadId: child,
          messageId,
          text: "Follow up after the original turn",
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const replacement = runs.find((row) => row.userMessageId === messageId)!;
      assert.equal(replacement.status, "queued");
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));

      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const withLock = executor.withLock;
      let pauseOnce = true;
      const pauseChildLock: typeof withLock = (key, effect) => {
        if (key !== child || !pauseOnce) return withLock(key, effect);
        pauseOnce = false;
        return Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(withLock(key, effect)),
        );
      };
      const lock = vi.spyOn(executor, "withLock").mockImplementation(pauseChildLock);
      yield* Effect.addFinalizer(() => Effect.sync(() => lock.mockRestore()));
      const recovery = yield* orchestrator.startTaskTimeouts.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(entered);
      yield* setChildRun(child, "completed", original);
      yield* orchestrator.resumeQueuedRun(child);
      yield* setChildRun(child, "running", replacement.id);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(recovery);
      assert.equal((yield* projection.getRun(child, replacement.id))?.status, "running");
      assert.isFalse(yield* projection.hasRunInterruptRequest(child, replacement.id));
      assert.deepEqual(yield* timeouts.claimed, []);
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.deepInclude(
        subagents.find((row) => row.id === task.id),
        {
          status: "cancelled",
          cancelledRunId: original,
          cancellationReason: "execution_timeout",
        },
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retries a transient finish failure after a live SQLite timeout claim", () =>
    Effect.gen(function* () {
      const { orchestrator, sink, timeouts, parentThreadId, request, delegate, setChildRun } =
        yield* setup;
      const task = yield* delegate(request("retry", "Batch", 1_000));
      const child = task.childThreadId!;
      yield* orchestrator.startTaskTimeouts;
      yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      const commandId = `command:system:execution-timeout:${task.id}:${deadline!.attempt_id}`;
      const attempts: Array<string> = [];
      const commitCommand = sink.commitCommand;
      const commit = vi.spyOn(sink, "commitCommand").mockImplementation((input) => {
        if (input.commandId !== commandId) return commitCommand(input);
        return Effect.gen(function* () {
          assert.isTrue(yield* timeouts.isClaimed(task.id).pipe(Effect.orDie));
          attempts.push(input.commandId);
          if (attempts.length <= 8)
            return yield* new EventSink.EventSinkWriteError({
              eventCount: input.events.length,
              commandId: input.commandId,
              cause: "Transient finish failure",
            });
          return yield* commitCommand(input);
        });
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => commit.mockRestore()));
      yield* TestClock.adjust(1_000);
      assert.deepEqual(attempts, [commandId]);
      assert.isTrue(yield* timeouts.isClaimed(task.id));
      yield* TestClock.adjust(99);
      assert.deepEqual(attempts, [commandId]);
      yield* TestClock.adjust(1);
      assert.deepEqual(attempts, [commandId, commandId]);
      assert.isTrue(yield* timeouts.isClaimed(task.id));
      // 7 more exponential retries: 200 + 400 + 800 + 1600 + 3200 + 6400 + 12800 = 25,400 ms.
      for (const delay of [200, 400, 800, 1_600, 3_200, 6_400, 12_800]) {
        yield* TestClock.adjust(delay);
      }
      assert.lengthOf(attempts, 9);
      assert.isTrue(attempts.every((id) => id === commandId));
      assert.deepEqual(yield* timeouts.claimed, []);
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.deepInclude(
        subagents.find((row) => row.id === task.id),
        {
          status: "cancelled",
          cancellationReason: "execution_timeout",
        },
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fires the scoped timer at the exact deadline and does not reset on run activity", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        parentThreadId,
        sink,
        timeouts,
        request,
        delegate,
        setChildRun,
        settle,
      } = yield* setup;
      const task = yield* delegate(request("clock", "Batch", 1_000));
      yield* orchestrator.startTaskTimeouts;
      const child = task.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      const original = yield* timeouts.deadlines;
      yield* TestClock.adjust(800);
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      yield* sink.write({
        events: [
          testEvents.runUpdated({
            id: "event:active-child",
            threadId: child,
            runId,
            occurredAt: yield* DateTime.now,
            payload: runs[0]!,
          }),
        ],
      });
      yield* TestClock.adjust(199);
      assert.deepEqual(yield* timeouts.deadlines, original);
      assert.deepEqual(yield* timeouts.claimed, []);
      const sequence = yield* sink.latestSequence({ threadId: parentThreadId });
      yield* TestClock.adjust(1);
      const marker = yield* sink
        .stream({
          afterSequence: sequence,
          threadId: parentThreadId,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === task.id &&
              event.payload.cancellationReason === "execution_timeout",
          ),
          Stream.runHead,
        );
      assert.equal(marker._tag, "Some");
      yield* settle(child, yield* setChildRun(child, "interrupted"));
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.equal(subagents.find((row) => row.id === task.id)?.status, "cancelled");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      name: "pauses a resumable timed-out task and grants a fresh budget on explicit resume",
      manual: false,
    },
    {
      name: "allows manual child Resume during a timeout pause without attaching an attempt or spending a continuation",
      manual: true,
    },
  ])("$name", ({ manual }) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        group,
        parentThreadId,
        request,
        delegate,
        setChildRun,
        settle,
        timeouts,
      } = yield* setup;
      const task = yield* delegate(request("timeout-pause-resume", "Batch", 1_000));
      yield* orchestrator.startTaskTimeouts;
      const child = task.childThreadId!;
      const run1 = yield* setChildRun(child, "running");
      const {
        runs: initialRuns,
        attempts: initialAttempts,
        providerThreads,
      } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
      const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
      const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
      const nativeId = "native:timeout-pause-resume";
      yield* sink.write({
        events: [
          testEvents.providerThreadUpdated({
            id: "event:timeout-pause-resume:provider",
            threadId: child,
            occurredAt: yield* DateTime.now,
            payload: { ...session, nativeThreadRef: { driver, nativeId, strength: "strong" } },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make("event:timeout-pause-resume:started-modes"),
            threadId: child,
            runId: run1,
            occurredAt: yield* DateTime.now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ],
      });

      const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
      yield* TestClock.adjust(1_000);
      const marker = yield* sink
        .stream({
          afterSequence: beforeTimeout,
          threadId: parentThreadId,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === task.id &&
              event.payload.cancellationReason === "execution_timeout",
          ),
          Stream.runHead,
        );
      assert.equal(marker._tag, "Some");

      yield* settle(child, yield* setChildRun(child, "interrupted", run1));
      const afterPause = yield* orchestrator.getThreadProjection(parentThreadId);
      const paused = afterPause.subagents.find((row) => row.id === task.id)!;
      assert.equal(paused.status, "waiting");
      assert.equal(paused.workState, "paused");
      assert.isFalse(paused.autoResumePending);
      assert.isUndefined(paused.cancelledRunId);
      assert.isUndefined(paused.cancellationReason);
      assert.deepInclude(paused.pause, {
        sourceRunId: run1,
        reason: "execution_timeout",
        requiredNativeSessionId: nativeId,
        canContinueInSession: true,
        remainingContinuations: 3,
      });
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.deepEqual(yield* timeouts.claimed, []);
      assert.equal((yield* group)?.state, "open");
      const pauseNotices = afterPause.messages.filter((message) =>
        message.text.startsWith("A delegated task paused."),
      );
      assert.lengthOf(pauseNotices, 1);
      assert.include(pauseNotices[0]!.text, '"reason":"execution_timeout"');

      // Time spent paused does not trigger another timeout.
      yield* TestClock.adjust(10_000);
      assert.deepEqual(yield* timeouts.claimed, []);

      if (manual) {
        const messageId = MessageId.make("message:timeout-pause-resume:manual");
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-pause-resume:manual"),
            threadId: child,
            messageId,
            text: "",
            manualContinuationOfRunId: run1,
          }),
        );
        const manualRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        assert.equal(manualRun.manualContinuationOfRunId, run1);
        yield* setChildRun(child, "running", manualRun.id);
        const sql = yield* SqlClient.SqlClient;
        const [timer] = yield* sql<{ attempt_id: string | null; remaining_ms: number }>`
            SELECT attempt_id, remaining_ms FROM orchestration_v2_projection_task_timeouts
            WHERE task_id = ${task.id}
          `;
        assert.deepEqual(timer, { attempt_id: null, remaining_ms: 0 });
        assert.deepEqual(yield* timeouts.deadlines, []);
        yield* settle(child, yield* setChildRun(child, "completed", manualRun.id));
        const afterManual = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id);
        assert.equal(afterManual?.workState, "paused");
        assert.deepEqual(afterManual?.pause, paused.pause);
      }

      yield* orchestrator.dispatch({
        type: "thread.delegatedTask.resume",
        commandId: CommandId.make("command:timeout-pause-resume:continue"),
        threadId: parentThreadId,
        taskId: task.id,
        expectedSourceRunId: run1,
      });
      const resumedRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
        (run) => run.turnLimitContinuationOfRunId === run1,
      )!;
      yield* setChildRun(child, "running", resumedRun.id);
      const [freshDeadline] = yield* timeouts.deadlines;
      const expectedDeadline = DateTime.toEpochMillis(yield* DateTime.now) + 1_000;
      assert.equal(freshDeadline?.timeout_at, expectedDeadline);

      // Unrelated subagent updates while running must not refill the fresh budget.
      yield* TestClock.adjust(400);
      const runningTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      yield* sink.write({
        events: [
          {
            type: "subagent.updated",
            id: EventId.make("event:timeout-pause-resume:progress"),
            threadId: parentThreadId,
            occurredAt: yield* DateTime.now,
            payload: { ...runningTask, updatedAt: yield* DateTime.now },
          },
        ],
      });
      const [unchangedDeadline] = yield* timeouts.deadlines;
      assert.equal(unchangedDeadline?.timeout_at, expectedDeadline);

      yield* settle(child, yield* setChildRun(child, "completed", resumedRun.id));
      const completed = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      assert.equal(completed.status, "completed");
      assert.isUndefined(completed.cancellationReason);
      assert.isUndefined(completed.pause);
      assert.equal((yield* group)?.state, "settled_notice_owed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "re-arms execution timeouts across continuations and settles as timed out when continuations run out",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          projection,
          group,
          parentThreadId,
          parentRunId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-exhaust", "Batch", 1_000));
        yield* orchestrator.startTaskTimeouts;
        const child = task.childThreadId!;
        let activeRunId = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-exhaust:provider",
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: {
                ...session,
                nativeThreadRef: { driver, nativeId: "native:timeout-exhaust", strength: "strong" },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-exhaust:started-modes"),
              threadId: child,
              runId: activeRunId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        const expireRun = Effect.fnUntraced(function* (runId: RunId) {
          const before = yield* sink.latestSequence({ threadId: parentThreadId });
          yield* TestClock.adjust(1_000);
          const marker = yield* sink
            .stream({
              afterSequence: before,
              threadId: parentThreadId,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  event.payload.id === task.id &&
                  event.payload.cancellationReason === "execution_timeout",
              ),
              Stream.runHead,
            );
          assert.equal(marker._tag, "Some");
          yield* settle(child, yield* setChildRun(child, "interrupted", runId));
        });

        for (const expectedRemaining of [3, 2, 1] as const) {
          yield* expireRun(activeRunId);
          const paused = (yield* orchestrator.getThreadRecords(parentThreadId, [
            "subagents",
          ])).subagents.find((row) => row.id === task.id)!;
          assert.equal(paused.workState, "paused");
          assert.equal(paused.pause?.reason, "execution_timeout");
          assert.equal(paused.pause?.remainingContinuations, expectedRemaining);
          yield* orchestrator.dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:timeout-exhaust:resume:${expectedRemaining}`),
            threadId: parentThreadId,
            taskId: task.id,
            expectedSourceRunId: activeRunId,
          });
          const nextRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.toSorted(
            (a, b) => b.ordinal - a.ordinal,
          )[0]!;
          assert.notEqual(nextRun.id, activeRunId);
          activeRunId = yield* setChildRun(child, "running", nextRun.id);
          const [deadline] = yield* timeouts.deadlines;
          assert.equal(deadline?.timeout_at, DateTime.toEpochMillis(yield* DateTime.now) + 1_000);
        }

        // With 0 continuations remaining, the next timeout settles terminally as cancelled.
        yield* expireRun(activeRunId);
        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.cancellationReason, "execution_timeout");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
        assert.deepEqual(yield* timeouts.deadlines, []);
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.equal((yield* group)?.state, "settled_notice_owed");
        const notice = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion
          ?.delivery?.waveNotice;
        assert.include(notice?.text, '"cancellationReason":"execution_timeout"');
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["subagent.stop", "task_cancel"] as const)(
    "preserves execution_timeout cancellationReason without waking parent when stopping a timeout-paused task via %s",
    (mode) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          parentRunId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request(`timeout-stop-${mode}`, undefined, 1_000));
        yield* orchestrator.startTaskTimeouts;
        const child = task.childThreadId!;
        const runId = yield* setChildRun(child, "running");
        const { runs: initialRuns, providerThreads } = yield* orchestrator.getThreadRecords(child, [
          "runs",
          "providerThreads",
        ]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: `event:timeout-stop-${mode}:provider`,
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: `native:timeout-stop-${mode}`,
                  strength: "strong",
                },
              },
            }),
          ],
        });

        const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
        yield* TestClock.adjust(1_000);
        yield* sink
          .stream({
            afterSequence: beforeTimeout,
            threadId: parentThreadId,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === task.id &&
                event.payload.cancellationReason === "execution_timeout",
            ),
            Stream.runHead,
          );
        yield* settle(child, yield* setChildRun(child, "interrupted", runId));
        const pausedBeforeStop = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(pausedBeforeStop.workState, "paused");
        assert.equal(pausedBeforeStop.pause?.reason, "execution_timeout");

        const messageCountBeforeStop = (yield* orchestrator.getThreadProjection(parentThreadId))
          .messages.length;
        if (mode === "subagent.stop") {
          yield* orchestrator.dispatch({
            type: "subagent.stop",
            commandId: CommandId.make(`command:timeout-stop:${mode}`),
            threadId: parentThreadId,
            runId: parentRunId,
            subagentId: task.id,
          });
        } else {
          yield* orchestrator.cancelDelegatedTask({
            parentThreadId,
            taskId: task.id,
            command: {
              type: "thread.stop",
              commandId: CommandId.make(`command:timeout-stop:${mode}`),
              threadId: child,
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          });
        }

        const parentAfterStop = yield* orchestrator.getThreadProjection(parentThreadId);
        const stopped = parentAfterStop.subagents.find((row) => row.id === task.id)!;
        assert.equal(stopped.status, "cancelled");
        assert.equal(stopped.cancellationReason, "execution_timeout");
        assert.isUndefined(stopped.workState);
        assert.isUndefined(stopped.pause);
        assert.equal(stopped.completionDelivery?.state, "disposed");
        assert.deepEqual(yield* timeouts.deadlines, []);
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.equal(parentAfterStop.messages.length, messageCountBeforeStop);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "rejects automatic restart continuation after a crash between timeout claim and Stop marker",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          projection,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-crash-restart", "Batch", 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-crash-restart:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-crash-restart",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-crash-restart:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        // Commit the timeout claim and simulate a crash before finishTimeoutClaim writes Stop.
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        const crashedAt = yield* DateTime.now;
        const crashedRun = (yield* projection.getRun(child, run1))!;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:timeout-crash-restart:recovered-run",
              threadId: child,
              runId: run1,
              occurredAt: crashedAt,
              payload: { ...crashedRun, status: "cancelled", completedAt: crashedAt },
            }),
          ],
        });

        // Before startTaskTimeouts finishes the claim, automatic restart must still be rejected.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-crash-restart:before-pause"),
            threadId: child,
            messageId: MessageId.make("message:timeout-crash-restart:before-pause"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: run1,
          }),
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);

        // Timeout recovery finishes the claim and pauses the task without writing a child interrupt.
        yield* orchestrator.startTaskTimeouts;
        const pausedTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(pausedTask.workState, "paused");
        assert.equal(pausedTask.pause?.reason, "execution_timeout");
        assert.isFalse(pausedTask.autoResumePending);
        assert.isFalse(yield* projection.hasRunInterruptRequest(child, run1));

        // Both restartStopRequested and the dispatch-locked handler reject automatic restart.
        const childProjection = yield* orchestrator.getThreadProjection(child);
        assert.isTrue(
          yield* restartStopRequested(
            orchestrator.getThreadRecords,
            orchestrator.isTaskTimeoutClaimed,
            childProjection.thread,
            childProjection.runs[0]!,
          ),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-crash-restart:after-pause"),
            threadId: child,
            messageId: MessageId.make("message:timeout-crash-restart:after-pause"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: run1,
          }),
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);

        // Stopping a crash-recovered paused task preserves cancelledRunId so stale restart work stays blocked.
        yield* orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("command:timeout-crash-restart:stop-paused"),
          threadId: parentThreadId,
          runId: pausedTask.runId!,
          subagentId: task.id,
        });
        const stoppedTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(stoppedTask.status, "cancelled");
        assert.equal(stoppedTask.cancelledRunId, run1);
        assert.equal(stoppedTask.cancellationReason, "execution_timeout");
        assert.isTrue(
          yield* restartStopRequested(
            orchestrator.getThreadRecords,
            orchestrator.isTaskTimeoutClaimed,
            childProjection.thread,
            childProjection.runs[0]!,
            childProjection.runs,
          ),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-crash-restart:after-stop"),
            threadId: child,
            messageId: MessageId.make("message:timeout-crash-restart:after-stop"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: run1,
          }),
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "resends an unattended owned prompt only without an earlier timeout claim (claimed: %s)",
    (claimed) =>
      Effect.gen(function* () {
        const { sink, request, delegate, setChildRun, timeouts } = yield* setup;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const task = yield* delegate(request("unattended-timeout", undefined, 1_000));
        const threadId = task.childThreadId!;
        const firstRunId = yield* setChildRun(threadId, "running");
        const [deadline] = yield* timeouts.deadlines;
        assert.equal(deadline?.child_run_id, firstRunId);
        if (claimed) {
          yield* TestClock.adjust(1_000);
          assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        }
        const now = yield* DateTime.now;
        const runId = RunId.make("run:unattended-timeout:2");
        const run = runEvent({ threadId, runId, ordinal: 2, status: "starting", now });
        yield* sink.write({
          events: [
            testEvents.messageUpdated({
              id: "event:unattended-timeout:prompt",
              runId,
              occurredAt: now,
              payload: messageFixture({
                id: run.payload.userMessageId,
                threadId,
                runId,
                role: "user",
                text: "Finish the delegated task.",
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: now,
              }),
            }),
            {
              ...run,
              payload: {
                ...run.payload,
                delegatedTaskId: task.id,
                startedAt: null,
                completedAt: null,
              },
            },
          ],
        });
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        const resends = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-resend:${runId}`),
        );
        assert.lengthOf(resends, claimed ? 0 : 1);
      }).pipe(Effect.provide(layerTestFreshMigrations)),
  );

  it.effect(
    "does not let a paused delegation suppress restart recovery of a later direct user turn",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-paused-user-turn", undefined, 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-paused-user-turn:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-paused-user-turn",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-paused-user-turn:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* setChildRun(child, "interrupted", run1);
        yield* orchestrator.startTaskTimeouts;
        yield* settle(child, run1);
        const pausedTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(pausedTask.workState, "paused");
        assert.equal(pausedTask.pause?.reason, "execution_timeout");

        // User sends a separate direct turn in the child thread while the delegation stays paused.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-paused-user-turn:user"),
            threadId: child,
            messageId: MessageId.make("message:timeout-paused-user-turn:user"),
            text: "Inspect this file manually.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
          }),
        );
        const userRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== run1,
        )!;
        assert.isUndefined(userRun.delegatedTaskId);
        const userRunId = yield* setChildRun(child, "running", userRun.id);
        const runningUserRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id === userRunId,
        )!;
        const cancelledAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:timeout-paused-user-turn:user-cancelled",
              threadId: child,
              runId: userRunId,
              occurredAt: cancelledAt,
              payload: { ...runningUserRun, status: "cancelled", completedAt: cancelledAt },
            }),
          ],
        });

        const childProjection = yield* orchestrator.getThreadProjection(child);
        const cancelledUserRun = childProjection.runs.find((run) => run.id === userRunId)!;
        assert.isFalse(
          yield* restartStopRequested(
            orchestrator.getThreadRecords,
            orchestrator.isTaskTimeoutClaimed,
            childProjection.thread,
            cancelledUserRun,
            childProjection.runs,
          ),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-paused-user-turn:restart"),
            threadId: child,
            messageId: MessageId.make("message:timeout-paused-user-turn:restart"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: userRunId,
          }),
        );
        const runsAfter = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs;
        assert.isTrue(runsAfter.some((run) => run.restartContinuationOfRunId === userRunId));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lets explicit task_cancel win over an in-flight timeout without pausing", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        parentThreadId,
        request,
        delegate,
        setChildRun,
        settle,
        timeouts,
      } = yield* setup;
      const task = yield* delegate(request("timeout-vs-cancel", undefined, 1_000));
      const child = task.childThreadId!;
      const run1 = yield* setChildRun(child, "running");
      const {
        runs: initialRuns,
        attempts: initialAttempts,
        providerThreads,
      } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
      const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
      const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          testEvents.providerThreadUpdated({
            id: "event:timeout-vs-cancel:provider",
            threadId: child,
            occurredAt: now,
            payload: {
              ...session,
              nativeThreadRef: { driver, nativeId: "native:timeout-vs-cancel", strength: "strong" },
            },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make("event:timeout-vs-cancel:started-modes"),
            threadId: child,
            runId: run1,
            occurredAt: now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ],
      });

      // Simulate the in-flight timeout window: claim + parent marker committed while run1 is still running.
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
      const markedAt = yield* DateTime.now;
      const beforeCancel = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      yield* sink.write({
        events: [
          {
            type: "subagent.updated",
            id: EventId.make("event:timeout-vs-cancel:marker"),
            threadId: parentThreadId,
            nodeId: task.id,
            occurredAt: markedAt,
            payload: {
              ...beforeCancel,
              cancelledRunId: run1,
              cancellationReason: "execution_timeout",
              updatedAt: markedAt,
            },
          },
        ],
      });

      // Explicit cancel arrives while the child run is still stopping from the timeout interrupt.
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: task.id,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("command:timeout-vs-cancel:explicit"),
          threadId: child,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      const cancelling = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id);
      assert.equal(cancelling?.cancelledRunId, run1);
      assert.equal(cancelling?.completionDelivery?.state, "disposed");
      assert.isUndefined(cancelling?.cancellationReason);
      assert.deepEqual(yield* timeouts.claimed, []);
      yield* settle(child, yield* setChildRun(child, "interrupted", run1));

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const settled = parent.subagents.find((row) => row.id === task.id)!;
      assert.equal(settled.status, "interrupted");
      assert.isUndefined(settled.workState);
      assert.isUndefined(settled.pause);
      assert.isUndefined(settled.cancellationReason);
      assert.equal(settled.completionDelivery?.state, "disposed");
      assert.deepEqual(yield* timeouts.claimed, []);
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.lengthOf(
        parent.messages.filter((message) => message.text.startsWith("A delegated task paused.")),
        0,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "lets explicit cancelDelegatedTask win even after the timed-out child run has already ended",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-vs-late-cancel", undefined, 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-vs-late-cancel:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-vs-late-cancel",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-vs-late-cancel:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        // Timeout claim + parent marker committed AND child run already ended before parent paused.
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        const markedAt = yield* DateTime.now;
        const beforeCancel = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        yield* sink.write({
          events: [
            {
              type: "subagent.updated",
              id: EventId.make("event:timeout-vs-late-cancel:marker"),
              threadId: parentThreadId,
              nodeId: task.id,
              occurredAt: markedAt,
              payload: {
                ...beforeCancel,
                cancelledRunId: run1,
                cancellationReason: "execution_timeout",
                updatedAt: markedAt,
              },
            },
          ],
        });
        yield* setChildRun(child, "interrupted", run1);

        // Explicit cancel arrives before parent settlement/pause commits.
        yield* orchestrator.cancelDelegatedTask({
          parentThreadId,
          taskId: task.id,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:timeout-vs-late-cancel:explicit"),
            threadId: child,
            stopDelegatedTasks: false,
          },
          stopDescendants: () => Effect.void,
        });
        yield* settle(child, run1);

        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(settled.status, "interrupted");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
        assert.isUndefined(settled.cancellationReason);
        assert.equal(settled.completionDelivery?.state, "disposed");
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.deepEqual(yield* timeouts.deadlines, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects thread.delegatedTask.resume for a paused seat once wave.stop commits", () =>
    Effect.gen(function* () {
      const { parentThreadId, parentRunId, parentNodeId, orchestrator, sink, setChildRun, settle } =
        yield* setup;
      const { wave } = yield* orchestrator.dispatch({
        type: "wave.request",
        commandId: CommandId.make("command:wave-stop-vs-resume"),
        parentThreadId,
        clientRequestId: "wave-stop-vs-resume",
        fingerprint: "wave-stop-vs-resume",
        manifest: {
          parentRunId,
          parentNodeId,
          maxParallel: 1,
          wakePolicy: "all_settled",
          seats: [
            {
              brief: "Timed seat",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              executionTimeoutMs: 1_000,
            },
          ],
        },
      });
      const waveId = wave!.waveId;
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "wave.member.launch",
        commandId: CommandId.make("command:wave-stop-vs-resume:launch"),
        parentThreadId,
        waveId,
        seatIndex: 0,
        finalAttempt: true,
      });
      const [task] = storedEvents.flatMap(({ event }) =>
        event.type === "subagent.updated" ? [event.payload] : [],
      );
      const child = task!.childThreadId!;
      yield* orchestrator.startTaskTimeouts;
      const run1 = yield* setChildRun(child, "running");
      const {
        runs: initialRuns,
        attempts: initialAttempts,
        providerThreads,
      } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
      const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
      const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          testEvents.providerThreadUpdated({
            id: "event:wave-stop-vs-resume:provider",
            threadId: child,
            occurredAt: now,
            payload: {
              ...session,
              nativeThreadRef: {
                driver,
                nativeId: "native:wave-stop-vs-resume",
                strength: "strong",
              },
            },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make("event:wave-stop-vs-resume:started-modes"),
            threadId: child,
            runId: run1,
            occurredAt: now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ],
      });

      const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
      yield* TestClock.adjust(1_000);
      yield* sink
        .stream({
          afterSequence: beforeTimeout,
          threadId: parentThreadId,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === task!.id &&
              event.payload.cancellationReason === "execution_timeout",
          ),
          Stream.runHead,
        );
      yield* settle(child, yield* setChildRun(child, "interrupted", run1));
      const paused = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task!.id)!;
      assert.equal(paused.workState, "paused");

      // Commit wave.stop without running the async stop worker.
      yield* orchestrator.dispatch({
        type: "wave.stop",
        commandId: CommandId.make("command:wave-stop-vs-resume:stop"),
        threadId: parentThreadId,
        waveId,
      });
      assert.equal((yield* orchestrator.getWave(parentThreadId, waveId))?.wave.status, "stopping");

      const rejected = yield* orchestrator
        .dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:wave-stop-vs-resume:resume"),
          threadId: parentThreadId,
          taskId: task!.id,
          expectedSourceRunId: run1,
        })
        .pipe(Effect.flip);
      assert.propertyVal(rejected, "cause", "The owning wave is stopping or has already settled.");
      assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  const resumeRefusal = (
    orchestrator: Pick<OrchestratorV2Shape, "dispatch">,
    commandId: string,
    parentThreadId: ThreadId,
    taskId: NodeId,
    expectedSourceRunId: RunId,
  ) =>
    orchestrator
      .dispatch({
        type: "thread.delegatedTask.resume",
        commandId: CommandId.make(commandId),
        threadId: parentThreadId,
        taskId,
        expectedSourceRunId,
      })
      .pipe(Effect.flip);

  it.effect("names the settled outcome when thread.delegatedTask.resume is refused", () =>
    Effect.gen(function* () {
      const { orchestrator, parentThreadId, request, delegate, setChildRun, settle } = yield* setup;
      const task = yield* delegate(request("resume-refused-settled"));
      const child = task.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      assert.propertyVal(
        yield* resumeRefusal(
          orchestrator,
          "command:resume-refused-settled:running",
          parentThreadId,
          task.id,
          runId,
        ),
        "cause",
        "This task is running, not paused. Check it with task_status.",
      );
      assert.propertyVal(
        yield* resumeRefusal(
          orchestrator,
          "command:resume-refused-settled:unknown",
          parentThreadId,
          NodeId.make("node:resume-refused-settled:unknown"),
          runId,
        ),
        "cause",
        "This task is not a delegated task of this thread.",
      );
      yield* settle(child, yield* setChildRun(child, "failed", runId));
      const command = {
        type: "thread.delegatedTask.resume" as const,
        commandId: CommandId.make("command:resume-refused-settled:failed"),
        threadId: parentThreadId,
        taskId: task.id,
        expectedSourceRunId: runId,
      };
      const reason = "This task failed and is not paused, so it cannot be resumed.";
      assert.propertyVal(yield* orchestrator.dispatch(command).pipe(Effect.flip), "cause", reason);
      // The rejected receipt keeps the reason for a retry that reuses the command id.
      const replay = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.equal(replay._tag, "OrchestratorCommandPreviouslyRejectedError");
      assert.propertyVal(replay, "detail", reason);
      assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("names an explicit Stop when it settles a task as interrupted", () =>
    Effect.gen(function* () {
      const { orchestrator, parentThreadId, request, delegate, setChildRun } = yield* setup;
      const task = yield* delegate(request("resume-refused-stopped"));
      const child = task.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: task.id,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("command:resume-refused-stopped:cancel"),
          threadId: child,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      assert.equal(settled.status, "interrupted");
      assert.equal(settled.cancelledRunId, runId);
      assert.propertyVal(
        yield* resumeRefusal(
          orchestrator,
          "command:resume-refused-stopped:stopped",
          parentThreadId,
          task.id,
          runId,
        ),
        "cause",
        "This task was stopped and is not paused, so it cannot be resumed.",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("names the current pause run and a pause that already continued", () =>
    Effect.gen(function* () {
      const { orchestrator, sink, parentThreadId, request, delegate, setChildRun, settle } =
        yield* setup;
      const task = yield* delegate(request("resume-refused-stale", "Batch", 1_000));
      yield* orchestrator.startTaskTimeouts;
      const child = task.childThreadId!;
      const run1 = yield* setChildRun(child, "running");
      const { runs, attempts, providerThreads } = yield* orchestrator.getThreadRecords(child, [
        "runs",
        "attempts",
        "providerThreads",
      ]);
      const session = providerThreads.find((row) => row.id === runs[0]!.providerThreadId)!;
      const attempt1 = attempts.find((row) => row.id === runs[0]!.activeAttemptId)!;
      yield* sink.write({
        events: [
          testEvents.providerThreadUpdated({
            id: "event:resume-refused-stale:provider",
            threadId: child,
            occurredAt: yield* DateTime.now,
            payload: {
              ...session,
              nativeThreadRef: {
                driver,
                nativeId: "native:resume-refused-stale",
                strength: "strong",
              },
            },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make("event:resume-refused-stale:started-modes"),
            threadId: child,
            runId: run1,
            occurredAt: yield* DateTime.now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ],
      });
      const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
      yield* TestClock.adjust(1_000);
      yield* sink
        .stream({
          afterSequence: beforeTimeout,
          threadId: parentThreadId,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === task.id &&
              event.payload.cancellationReason === "execution_timeout",
          ),
          Stream.runHead,
        );
      yield* settle(child, yield* setChildRun(child, "interrupted", run1));
      const paused = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      assert.equal(paused.workState, "paused");

      const stale = RunId.make("run:resume-refused-stale");
      assert.propertyVal(
        yield* resumeRefusal(
          orchestrator,
          "command:resume-refused-stale:stale",
          parentThreadId,
          task.id,
          stale,
        ),
        "cause",
        `This task is paused at run ${run1}, not ${stale}. Check it with task_status, then pass expectedSourceRunId ${run1}.`,
      );
      yield* orchestrator.dispatch({
        type: "thread.delegatedTask.resume",
        commandId: CommandId.make("command:resume-refused-stale:current"),
        threadId: parentThreadId,
        taskId: task.id,
        expectedSourceRunId: run1,
      });
      assert.propertyVal(
        yield* resumeRefusal(
          orchestrator,
          "command:resume-refused-stale:continued",
          parentThreadId,
          task.id,
          run1,
        ),
        "cause",
        "This task already continued from that pause and is running. Check it with task_status.",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "settles a timed-out wave seat terminally instead of pausing once wave.stop commits",
    () =>
      Effect.gen(function* () {
        const {
          parentThreadId,
          parentRunId,
          parentNodeId,
          orchestrator,
          sink,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const { wave } = yield* orchestrator.dispatch({
          type: "wave.request",
          commandId: CommandId.make("command:wave-stop-vs-timeout-pause"),
          parentThreadId,
          clientRequestId: "wave-stop-vs-timeout-pause",
          fingerprint: "wave-stop-vs-timeout-pause",
          manifest: {
            parentRunId,
            parentNodeId,
            maxParallel: 1,
            wakePolicy: "all_settled",
            seats: [
              {
                brief: "Timed seat stopping with wave",
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                executionTimeoutMs: 1_000,
              },
            ],
          },
        });
        const waveId = wave!.waveId;
        const { storedEvents } = yield* orchestrator.dispatch({
          type: "wave.member.launch",
          commandId: CommandId.make("command:wave-stop-vs-timeout-pause:launch"),
          parentThreadId,
          waveId,
          seatIndex: 0,
          finalAttempt: true,
        });
        const [task] = storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated" ? [event.payload] : [],
        );
        const child = task!.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:wave-stop-vs-timeout-pause:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:wave-stop-vs-timeout-pause",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:wave-stop-vs-timeout-pause:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        // Simulate timeout claim + parent timeout marker committed while run1 is still stopping.
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        const markedAt = yield* DateTime.now;
        const beforeStop = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task!.id)!;
        yield* sink.write({
          events: [
            {
              type: "subagent.updated",
              id: EventId.make("event:wave-stop-vs-timeout-pause:marker"),
              threadId: parentThreadId,
              nodeId: task!.id,
              occurredAt: markedAt,
              payload: {
                ...beforeStop,
                cancelledRunId: run1,
                cancellationReason: "execution_timeout",
                updatedAt: markedAt,
              },
            },
          ],
        });

        // wave.stop commits while the child run is stopping from the timeout interrupt.
        yield* orchestrator.dispatch({
          type: "wave.stop",
          commandId: CommandId.make("command:wave-stop-vs-timeout-pause:stop"),
          threadId: parentThreadId,
          waveId,
        });
        assert.equal(
          (yield* orchestrator.getWave(parentThreadId, waveId))?.wave.status,
          "stopping",
        );

        yield* settle(child, yield* setChildRun(child, "interrupted", run1));
        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task!.id)!;
        assert.equal(settled.status, "cancelled");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
        assert.equal((yield* orchestrator.getWave(parentThreadId, waveId))?.wave.status, "settled");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["failed_source", "completed_source", "non_reloadable_session"] as const)(
    "settles terminally on timeout when session is ineligible (%s)",
    (reason) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request(`timeout-ineligible-${reason}`, "Batch", 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const providerThread = providerThreads.find(
          (row) => row.id === initialRuns[0]!.providerThreadId,
        )!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        const events: Array<OrchestrationV2DomainEvent> = [
          testEvents.providerThreadUpdated({
            id: `event:timeout-ineligible-${reason}:provider`,
            threadId: child,
            occurredAt: now,
            payload: {
              ...providerThread,
              nativeThreadRef: {
                driver,
                nativeId: `native:timeout-ineligible-${reason}`,
                strength: "strong",
              },
            },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make(`event:timeout-ineligible-${reason}:started-modes`),
            threadId: child,
            runId: run1,
            occurredAt: now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ];
        if (reason === "non_reloadable_session") {
          events.push({
            type: "provider-session.attached",
            id: EventId.make(`event:timeout-ineligible-${reason}:session`),
            threadId: child,
            occurredAt: now,
            payload: {
              id: providerThread.providerSessionId!,
              providerInstanceId: modelSelection.instanceId,
              driver,
              status: "stopped",
              cwd: "/repo",
              model: modelSelection.model,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                sessions: {
                  ...CodexProviderCapabilitiesV2.sessions,
                  canResumeSessionAfterRestart: false,
                },
              },
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });
        }
        yield* sink.write({ events });

        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* setChildRun(
          child,
          reason === "failed_source"
            ? "failed"
            : reason === "completed_source"
              ? "completed"
              : "interrupted",
          run1,
        );
        yield* orchestrator.startTaskTimeouts;
        yield* settle(child, run1);
        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.cancellationReason, "execution_timeout");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "restores timeout pause and refunds remainingContinuations when a resumed run is cancelled before prompt delivery",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          projection,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
        } = yield* setup;
        const task = yield* delegate(request("timeout-refund-cancel", "Batch", 1_000));
        yield* orchestrator.startTaskTimeouts;
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const providerThread = providerThreads.find(
          (row) => row.id === initialRuns[0]!.providerThreadId,
        )!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-refund-cancel:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...providerThread,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-refund-cancel",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-refund-cancel:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
        yield* TestClock.adjust(1_000);
        yield* sink
          .stream({
            afterSequence: beforeTimeout,
            threadId: parentThreadId,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === task.id &&
                event.payload.cancellationReason === "execution_timeout",
            ),
            Stream.runHead,
          );
        yield* settle(child, yield* setChildRun(child, "interrupted", run1));

        yield* orchestrator.dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:timeout-refund-cancel:resume"),
          threadId: parentThreadId,
          taskId: task.id,
          expectedSourceRunId: run1,
        });
        const run2 = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== run1,
        )!;
        const crashedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:timeout-refund-cancel:cancelled-start",
              threadId: child,
              runId: run2.id,
              occurredAt: crashedAt,
              payload: { ...run2, status: "cancelled", completedAt: crashedAt },
            }),
          ],
        });
        yield* settle(child, run2.id);

        const restored = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(restored.workState, "paused");
        assert.equal(restored.pause?.reason, "execution_timeout");
        assert.equal(restored.pause?.sourceRunId, run1);
        assert.equal(restored.pause?.occurrenceRunId, run2.id);
        assert.equal(restored.pause?.remainingContinuations, 3);
        assert.equal((yield* projection.getRun(child, run2.id))?.status, "cancelled");

        // An explicit stop on an undelivered resumed continuation settles terminally instead of re-pausing.
        yield* orchestrator.dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:timeout-refund-cancel:resume-2"),
          threadId: parentThreadId,
          taskId: task.id,
          expectedSourceRunId: run1,
        });
        const run3 = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== run1 && run.id !== run2.id,
        )!;
        const stoppedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "turn-item.updated",
              id: EventId.make("event:timeout-refund-cancel:user-stop-marker"),
              threadId: child,
              runId: run3.id,
              occurredAt: stoppedAt,
              payload: {
                id: TurnItemId.make("item:timeout-refund-cancel:user-stop-marker"),
                threadId: child,
                runId: run3.id,
                nodeId: run3.rootNodeId,
                providerThreadId: run3.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Interrupt",
                startedAt: stoppedAt,
                completedAt: stoppedAt,
                updatedAt: stoppedAt,
                type: "run_interrupt_request",
                message: "Run stop requested",
              },
            },
            testEvents.runUpdated({
              id: "event:timeout-refund-cancel:stopped-before-delivery",
              threadId: child,
              runId: run3.id,
              occurredAt: stoppedAt,
              payload: { ...run3, status: "cancelled", completedAt: stoppedAt },
            }),
          ],
        });
        yield* settle(child, run3.id);
        const stopped = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(stopped.status, "cancelled");
        assert.isUndefined(stopped.workState);
        assert.isUndefined(stopped.pause);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "retains the budget across pause and explicit resume and drops it on a fresh follow-up",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          group,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("paused", "Batch", 1_000));
        const child = task.childThreadId!;
        const sourceRunId = yield* setChildRun(child, "running");
        const [initial] = yield* timeouts.deadlines;
        yield* TestClock.adjust(275);
        yield* setChildRun(child, "failed");
        const now = yield* DateTime.now;
        const { runs, providerThreads } = yield* orchestrator.getThreadRecords(child, [
          "runs",
          "providerThreads",
        ]);
        const source = runs[0]!;
        const session = providerThreads.find((row) => row.id === source.providerThreadId)!;
        const nativeId = "native:paused-task";
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:paused-task-provider",
              threadId: child,
              occurredAt: now,
              payload: { ...session, nativeThreadRef: { driver, nativeId, strength: "strong" } },
            }),
            {
              type: "delegated_task.paused",
              id: EventId.make("event:paused-task"),
              threadId: parentThreadId,
              occurredAt: now,
              payload: {
                ...task,
                workState: "paused",
                autoResumePending: false,
                status: "waiting",
                pause: {
                  sourceRunId,
                  reason: "turn_limit",
                  partialSummary: "Partially done",
                  requiredNativeSessionId: nativeId,
                  canContinueInSession: true,
                  remainingContinuations: 3,
                  startedModes: { runtimeMode: "full-access", interactionMode: "default" },
                },
              },
            },
          ],
        });
        yield* settle(child, sourceRunId);
        yield* settle(child, sourceRunId);
        assert.deepEqual(yield* timeouts.deadlines, []);
        const paused = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(
          paused.messages.filter((message) => message.text.startsWith("A delegated task paused."))
            .length,
          1,
        );
        assert.equal((yield* group)?.member_count, 1);
        assert.equal((yield* group)?.state, "open");
        yield* TestClock.adjust(10_000);
        yield* orchestrator.dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:resume-timed-task"),
          threadId: parentThreadId,
          taskId: task.id,
          expectedSourceRunId: sourceRunId,
        });
        const resumed = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== sourceRunId,
        )!;
        yield* setChildRun(child, "running", resumed.id);
        const [current] = yield* timeouts.deadlines;
        assert.equal(current?.timeout_at, DateTime.toEpochMillis(yield* DateTime.now) + 725);
        assert.isFalse(yield* timeouts.claim(initial!, yield* DateTime.now));
        assert.equal((yield* group)?.member_count, 1);
        yield* settle(child, yield* setChildRun(child, "completed", resumed.id));
        assert.equal((yield* group)?.state, "settled_notice_owed");
        const followUp = yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:fresh-timed-task"),
            threadId: child,
            messageId: MessageId.make("message:fresh-timed-task"),
            text: "Fresh request",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const newTask = followUp.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated" && event.payload.id !== task.id ? [event.payload] : [],
        )[0]!;
        assert.isDefined(newTask);
        assert.isUndefined(newTask.wakeGroup);
        assert.isUndefined(newTask.executionTimeoutMs);
        assert.isUndefined(newTask.cancellationReason);
        assert.equal(newTask.completionWake, "always");
        assert.deepEqual(yield* timeouts.deadlines, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["no delegated Stop", "different owner", "different wave"] as const)(
    "keeps a committed timeout claim after Stop with %s",
    (scope) =>
      Effect.gen(function* () {
        const { orchestrator, parentThreadId, request, delegate, setChildRun, settle, timeouts } =
          yield* setup;
        const task = yield* delegate(request("disposed-timeout", undefined, 1_000));
        const child = task.childThreadId!;
        const runId = yield* setChildRun(child, "running");
        const [deadline] = yield* timeouts.deadlines;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:stop-parent-keep-delegate"),
          threadId: parentThreadId,
          stopDelegatedTasks: false,
        });
        if (scope !== "no delegated Stop") {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* outbox.enqueue([
            {
              id: "unrelated-delegated-stop",
              commandId: CommandId.make("command:unrelated-delegated-stop"),
              threadId: parentThreadId,
              request: {
                type: "delegated-tasks.stop",
                ...(scope === "different owner"
                  ? { ownerRunIds: [RunId.make("run:another-owner")] }
                  : { waveId: "wave:another-wave" }),
              },
            },
          ]);
        }
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* setChildRun(child, "completed", runId);
        yield* settle(child, runId);
        yield* orchestrator.startTaskTimeouts;
        const parent = yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
          "messages",
        ]);
        const result = parent.subagents.find(({ id }) => id === task.id);
        assert.include(result, {
          status: "cancelled",
          cancelledRunId: runId,
          cancellationReason: "execution_timeout",
        });
        assert.equal(result?.completionDelivery?.state, "disposed");
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.isFalse(
          parent.messages.some(({ delegatedCompletion }) => delegatedCompletion !== undefined),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not claim a timeout after manual Stop commits", () =>
    Effect.gen(function* () {
      const { orchestrator, timeouts, request, delegate, setChildRun } = yield* setup;
      const task = yield* delegate(request("manual-stop", "Batch", 1_000));
      const child = task.childThreadId!;
      yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(999);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:timed-task:manual-stop"),
        threadId: child,
      });
      yield* TestClock.adjust(1);
      assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
      assert.deepEqual(yield* timeouts.deadlines, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles a timed wave seat once and includes the reason in the wave wake", () =>
    Effect.gen(function* () {
      const {
        parentThreadId,
        parentRunId,
        parentNodeId,
        orchestrator,
        projection,
        timeouts,
        setChildRun,
        settle,
      } = yield* setup;
      const { wave } = yield* orchestrator.dispatch({
        type: "wave.request",
        commandId: CommandId.make("command:timed-wave"),
        parentThreadId,
        clientRequestId: "timed-wave",
        fingerprint: "timed-wave",
        manifest: {
          parentRunId,
          parentNodeId,
          maxParallel: 1,
          wakePolicy: "all_settled",
          seats: [
            {
              brief: "Timed seat",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              executionTimeoutMs: 1_000,
            },
          ],
        },
      });
      const waveId = wave!.waveId;
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "wave.member.launch",
        commandId: CommandId.make("command:timed-wave:launch"),
        parentThreadId,
        waveId,
        seatIndex: 0,
        finalAttempt: true,
      });
      const [task] = storedEvents.flatMap(({ event }) =>
        event.type === "subagent.updated" ? [event.payload] : [],
      );
      assert.equal(task?.executionTimeoutMs, 1_000);
      const child = task!.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
      yield* setChildRun(child, "completed");
      yield* orchestrator.startTaskTimeouts;
      yield* settle(child, runId);
      yield* orchestrator.recoverDelegatedTasks;
      const persisted = yield* orchestrator.getWave(parentThreadId, waveId);
      assert.equal(persisted?.wave.status, "settled");
      assert.equal(persisted?.wave.settled_members, 1);
      assert.equal(persisted?.members[0]?.status, "cancelled");
      const cohort = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion;
      assert.include(
        cohort?.delivery?.waveNotice?.text,
        '"cancellationReason":"execution_timeout"',
      );
      assert.deepEqual(cohort?.pendingWaveNotices, []);
    }).pipe(Effect.provide(layerTest)),
  );

  const setupGrandchild = Effect.gen(function* () {
    const harness = yield* setup;
    const owner = yield* harness.delegate(harness.request("timed-owner", "Batch", 1_000));
    const childThreadId = owner.childThreadId!;
    const childRunId = yield* harness.setChildRun(childThreadId, "running");
    const childRun = (yield* harness.projection.getRun(childThreadId, childRunId))!;
    const grandchild = yield* harness.delegate({
      ...harness.request("nested", "Nested"),
      parentThreadId: childThreadId,
      parentRunId: childRunId,
      parentNodeId: childRun.rootNodeId!,
    });
    const source = grandchild.childThreadId!;
    const grandchildRun = (yield* harness.orchestrator.getThreadRecords(source, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const approval = (
      kind: "command" | "user_input" | "auth_refresh",
      status: "pending" | "resolved",
    ): OrchestrationV2DomainEvent =>
      testEvents.runtimeRequestUpdated({
        id: `event:grandchild:${kind}:${status}`,
        threadId: source,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`request:grandchild:${kind}`),
          nodeId: grandchildRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status,
          responseCapability: { type: "not_resumable", reason: "Test request" },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        },
      });
    const secret = (pending: boolean): OrchestrationV2DomainEvent =>
      testEvents.turnItemUpdated({
        id: `event:grandchild:secret:${pending}`,
        occurredAt: now,
        payload: turnItemFixture({
          type: "secret_request",
          id: TurnItemId.make("turn-item:grandchild:secret"),
          threadId: source,
          runId: grandchildRun.id,
          nodeId: grandchildRun.rootNodeId,
          ordinal: 10,
          status: pending ? "waiting" : "completed",
          label: "API token",
          reason: "Connect the test application",
          title: "API token",
          startedAt: now,
          completedAt: pending ? null : now,
          updatedAt: now,
          secretStatus: pending ? "pending" : "saved",
        }),
      });
    const pauseEvidence = {
      reason: "turn_limit",
      sourceRunId: grandchildRun.id,
      partialSummary: "Partial work",
      requiredNativeSessionId: "native:grandchild",
      canContinueInSession: true,
      remainingContinuations: 3,
    } as const;
    const pause = (paused: boolean): OrchestrationV2DomainEvent => ({
      type: paused ? "delegated_task.paused" : "subagent.updated",
      id: EventId.make(`event:grandchild:pause:${paused}`),
      threadId: childThreadId,
      occurredAt: now,
      payload: {
        ...grandchild,
        ...(paused ? { workState: "paused", status: "waiting" } : { status: "running" }),
        autoResumePending: false,
        pause: paused ? pauseEvidence : { ...pauseEvidence, remainingContinuations: 2 },
      },
    });
    return { ...harness, owner, source, approval, secret, pause };
  });

  it.effect("suspends across overlapping blockers in all five projected kinds", () =>
    Effect.gen(function* () {
      const { owner, source, sink, approval, secret, pause, timeouts } = yield* setupGrandchild;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const [initial] = yield* timeouts.deadlines;
      assert.equal(initial?.timeout_at, now + 1_000);
      yield* TestClock.adjust(350);
      yield* sink.write({
        events: [approval("command", "pending"), approval("user_input", "pending")],
      });
      assert.deepEqual(yield* timeouts.deadlines, []);
      yield* TestClock.adjust(2_000);
      yield* sink.write({
        events: [approval("auth_refresh", "pending"), secret(true), pause(true)],
      });
      const blockers = yield* sql`
        SELECT blocker_kind, source_thread_id FROM orchestration_v2_projection_task_timeout_blockers
        WHERE timed_task_id = ${owner.id} ORDER BY blocker_kind
      `;
      assert.deepEqual(
        blockers,
        ["approval", "auth_refresh", "paused_task", "secret_request", "user_input"].map(
          (blocker_kind) => ({ blocker_kind, source_thread_id: source }),
        ),
      );
      yield* sink.write({
        events: [
          approval("command", "resolved"),
          approval("auth_refresh", "resolved"),
          secret(false),
          pause(false),
        ],
      });
      assert.deepEqual(yield* timeouts.deadlines, []);
      yield* sink.write({ events: [approval("user_input", "resolved")] });
      const [resumed] = yield* timeouts.deadlines;
      assert.equal(resumed?.timeout_at, now + 3_000);
      yield* TestClock.adjust(649);
      assert.isFalse(yield* timeouts.claim(resumed!, yield* DateTime.now));
      yield* TestClock.adjust(1);
      assert.isTrue(yield* timeouts.claim(resumed!, yield* DateTime.now));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["blocker", "claim"] as const)(
    "serializes the grandchild blocker race with %s first",
    (first) =>
      Effect.gen(function* () {
        const { sink, approval, timeouts, owner } = yield* setupGrandchild;
        const sql = yield* SqlClient.SqlClient;
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        const claim = DateTime.now.pipe(Effect.flatMap((now) => timeouts.claim(deadline!, now)));
        const block = sink.write({ events: [approval("user_input", "pending")] });
        const writerHeld = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holdWriter = Deferred.succeed(writerHeld, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const writeFirst = Effect.gen(function* () {
          if (first === "claim") yield* claim;
          yield* holdWriter;
        });
        const writeSecond = Effect.gen(function* () {
          if (first === "claim") yield* block;
          else yield* claim;
        });
        // The event sink publishes on commit, so its write cannot sit inside this transaction.
        if (first === "blocker") yield* block;
        const winner = yield* sql
          .withTransaction(writeFirst)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(writerHeld);
        const loser = yield* writeSecond.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(winner);
        yield* Fiber.join(loser);
        assert.equal(yield* timeouts.isClaimed(owner.id), first === "claim");
        const rows = yield* sql`
        SELECT blocker_kind FROM orchestration_v2_projection_task_timeout_blockers WHERE timed_task_id = ${owner.id}
      `;
        assert.lengthOf(rows, first === "blocker" ? 1 : 0);
        assert.deepEqual(yield* timeouts.deadlines, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("clears a refused claim without rescheduling its attempt", () =>
    Effect.gen(function* () {
      const { orchestrator, parentThreadId, timeouts, request, delegate, setChildRun } =
        yield* setup;
      const task = yield* delegate(request("refused", "Batch", 1_000));
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:group:restrict-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* setChildRun(task.childThreadId!, "running");
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
      yield* orchestrator.startTaskTimeouts;
      assert.deepEqual(yield* timeouts.claimed, []);
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.isUndefined(
        subagents.find((candidate) => candidate.id === task.id)?.cancellationReason,
      );
    }).pipe(Effect.provide(layerTest)),
  );
});
