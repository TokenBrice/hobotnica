import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import { commands } from "./testkit/OrchestrationBuilders.ts";
import {
  capRun,
  childId,
  finish,
  launch,
  layerTest as layerWave,
  lifecycleOracle,
  modelSelection,
  request,
  seed,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

const layerTest = ThreadManagementServiceTestkit.layer.pipe(Layer.provideMerge(layerWave));

const delegate = Effect.fnUntraced(function* (parentThreadId: ThreadId, task: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const run = (yield* orchestrator.getThreadRecords(parentThreadId, ["runs"])).runs.at(-1)!;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`delegate:${task}`),
    parentThreadId,
    parentRunId: run.id,
    parentNodeId: run.rootNodeId!,
    task,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
  return subagents.find((candidate) => candidate.prompt === task)!;
});

const userMessage = (threadId: ThreadId, text: string) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make(`send:${threadId}:${text}`),
        messageId: MessageId.make(`message:${threadId}:${text}`),
        threadId,
        text,
        createdBy: "user",
        creationSource: "web",
      }),
    ),
  );

const latestRunStatus = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    Effect.map(
      orchestrator.getThreadRecords(threadId, ["runs"]),
      ({ runs }) => runs.at(-1)?.status,
    ),
  );

const isStopped = (status: string | undefined) =>
  status === "cancelled" || status === "interrupted";

it.layer(layerTest)("delegated work scoping", (it) => {
  it.effect("wave.stop spares what a user's later message in a settled seat delegated", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parent = yield* seed("wave-stop-scope");
      const { wave } = yield* orchestrator.dispatch(request(parent, "scope", "all_settled", 2));
      const waveId = wave!.waveId;
      const settled = childId(yield* launch(parent.threadId, waveId, 0));
      const active = childId(yield* launch(parent.threadId, waveId, 1));
      const seatDelegate = yield* delegate(active, "work the running seat needs");
      yield* finish(settled);
      yield* userMessage(settled, "Look into something else");
      const userDelegate = yield* delegate(settled, "work the user asked for");

      yield* threads.stopDelegatedTasks({
        threadId: parent.threadId,
        commandId: CommandId.make("command:wave-stop-scope"),
        waveId,
      });

      assert.isFalse(isStopped(yield* latestRunStatus(settled)));
      assert.isFalse(isStopped(yield* latestRunStatus(userDelegate.childThreadId!)));
      assert.isTrue(isStopped(yield* latestRunStatus(seatDelegate.childThreadId!)));
      assert.isTrue(isStopped(yield* latestRunStatus(active)));
    }),
  );

  it.effect(
    "wave.stop spares a direct user follow-up started after the parent read and before child dispatch",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed("wave-stop-delayed-race");
        const { wave } = yield* orchestrator.dispatch(
          request(parent, "delayed-race", "all_settled", 2),
        );
        const waveId = wave!.waveId;
        const settled = childId(yield* launch(parent.threadId, waveId, 0));
        const active = childId(yield* launch(parent.threadId, waveId, 1));
        const seatDelegate = yield* delegate(active, "delayed race: work the running seat needs");

        const parentReadReached = yield* Deferred.make<void>();
        const releaseStop = yield* Deferred.make<void>();
        let gatedFirstRead = false;
        const gatedOrchestrator: Orchestrator.OrchestratorV2Shape = {
          ...orchestrator,
          getThreadRecords: (threadId, fields, filter) =>
            Effect.gen(function* () {
              const records = yield* orchestrator.getThreadRecords(threadId, fields, filter);
              if (
                !gatedFirstRead &&
                threadId === parent.threadId &&
                fields.length === 1 &&
                fields[0] === "subagents" &&
                filter === undefined
              ) {
                gatedFirstRead = true;
                yield* Deferred.succeed(parentReadReached, undefined);
                yield* Deferred.await(releaseStop);
              }
              return records;
            }),
        };

        const stopFiber = yield* ThreadManagementService.ThreadManagementService.use((threads) =>
          threads.stopDelegatedTasks({
            threadId: parent.threadId,
            commandId: CommandId.make("command:wave-stop-delayed-race"),
            waveId,
          }),
        ).pipe(
          Effect.provide(
            ThreadManagementServiceTestkit.layer.pipe(
              Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, gatedOrchestrator)),
            ),
            { local: true },
          ),
          Effect.forkChild,
        );

        // Seat 0 settles and receives a direct ordinal-2 user message AFTER the parent read
        // and BEFORE the wave stop dispatches thread.stop to seat 0.
        yield* Effect.raceFirst(
          Deferred.await(parentReadReached),
          Fiber.join(stopFiber).pipe(
            Effect.andThen(Effect.die("stopDelegatedTasks exited before reading parent tasks")),
          ),
        );
        yield* finish(settled);
        yield* userMessage(settled, "Look into something else");
        const userDelegate = yield* delegate(settled, "delayed race: work the user asked for");

        yield* Deferred.succeed(releaseStop, undefined);
        yield* Fiber.join(stopFiber);

        const settledRecords = yield* orchestrator.getThreadRecords(settled, ["runs", "turnItems"]);
        assert.lengthOf(settledRecords.runs, 2);
        assert.equal(settledRecords.runs[0]?.status, "completed");
        const followUpRun = settledRecords.runs[1]!;
        assert.equal(followUpRun.ordinal, 2);
        assert.equal(followUpRun.status, "starting");
        assert.isFalse(
          settledRecords.turnItems.some(
            (item) =>
              item.runId === followUpRun.id &&
              (item.type === "run_interrupt_request" || item.type === "run_interrupt_result"),
          ),
        );
        assert.isFalse(isStopped(yield* latestRunStatus(userDelegate.childThreadId!)));
        assert.isTrue(isStopped(yield* latestRunStatus(seatDelegate.childThreadId!)));
        assert.isTrue(isStopped(yield* latestRunStatus(active)));
      }),
  );

  it.effect.each(["thread.stop", "run.interrupt"] as const)(
    "a seat that reaches its request cap after the parent's %s settles instead of pausing",
    (type) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`cap-after-${type}`);
        const { wave } = yield* orchestrator.dispatch(request(parent, type, "all_settled", 2, 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const commandId = CommandId.make(`command:cap-after:${type}`);
        yield* orchestrator.dispatch(
          type === "thread.stop"
            ? { type, commandId, threadId: parent.threadId }
            : { type, commandId, threadId: parent.threadId, runId: parent.runId, holdQueue: true },
        );
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "stopping");

        yield* capRun(child, "Partial result");

        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        assert.notEqual(subagents[0]?.workState, "paused");
        assert.isNotNull(subagents[0]?.completedAt);
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
      }),
  );

  it.effect("a plain thread stop under a mode limit refuses a linked environment's task", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("remote-limit");
      const task = yield* delegate(parent.threadId, "remote work");
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:remote-limit"),
            type: "subagent.updated",
            threadId: parent.threadId,
            occurredAt: now,
            payload: {
              ...task,
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("environment:elsewhere"),
                threadId: ThreadId.make("thread:elsewhere"),
                label: "Elsewhere",
              },
            },
          },
        ],
      });
      const dispatched: Array<string> = [];
      const stop = (key: string) =>
        threads.stopDelegatedTasks({
          threadId: parent.threadId,
          commandId: CommandId.make(`command:remote-limit:${key}`),
          remoteDispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 0, storedEvents: [] };
            }),
        });
      const refused = yield* stop("limited").pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(refused));
      assert.include(Exit.isFailure(refused) ? Cause.pretty(refused.cause) : "", "thread.stop");
      assert.deepEqual(dispatched, []);
      yield* stop("unlimited");
      assert.deepEqual(dispatched, ["delegated_task.remote.complete"]);
    }),
  );

  it.effect("a nested task's pause wakes its settled parent without writing the grandparent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const grandparent = yield* seed("nested-pause");
      const task = yield* delegate(grandparent.threadId, "nested parent");
      const parentThreadId = task.childThreadId!;
      yield* finish(parentThreadId);
      // An unrelated agent's message binds no follow-up, so the grandparent tracks nothing here.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:nested-pause:unrelated"),
          messageId: MessageId.make("message:nested-pause:unrelated"),
          threadId: parentThreadId,
          text: "Delegate this",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:nested-pause:unrelated"),
        }),
      );
      const nested = yield* delegate(parentThreadId, "nested child");
      yield* finish(parentThreadId);
      const taskIds = Effect.map(
        orchestrator.getThreadRecords(grandparent.threadId, ["subagents"]),
        ({ subagents }) => subagents.map(({ id }) => id),
      );
      const before: ReadonlyArray<NodeId> = yield* taskIds;

      yield* capRun(nested.childThreadId!, "Partial nested result");

      const { subagents, messages } = yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
        "messages",
      ]);
      assert.equal(subagents[0]?.workState, "paused");
      assert.equal(messages.at(-1)?.notification?.source.kind, "delegated_task");
      assert.deepEqual(yield* taskIds, before);
    }),
  );

  it.effect("only one of two threads implementing the same plan at once starts it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const [first, second, author] = ["first", "second", "author"].map((name) =>
        ThreadId.make(`thread:plan-${name}`),
      ) as [ThreadId, ThreadId, ThreadId];
      for (const threadId of [first, second, author])
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make("project:plans"),
            title: threadId,
            modelSelection,
          }),
        );
      const planId = PlanId.make("plan:shared");
      yield* projections.apply({
        id: EventId.make("event:plan:shared"),
        type: "plan.updated",
        threadId: author,
        occurredAt: now,
        payload: {
          id: planId,
          threadId: author,
          runId: null,
          nodeId: NodeId.make("node:plan:shared"),
          kind: "proposed_plan",
          status: "active",
          markdown: "# Plan",
        },
      });
      const implement = (threadId: ThreadId) =>
        orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`implement:${threadId}`),
            messageId: MessageId.make(`message:implement:${threadId}`),
            threadId,
            text: "Implement the plan.",
            sourcePlanRef: { threadId: author, planId },
            dispatchMode: { type: "defer_start" },
          }),
        );
      const exits = yield* Effect.all(
        [Effect.exit(implement(first)), Effect.exit(implement(second))],
        { concurrency: "unbounded" },
      );
      assert.lengthOf(exits.filter(Exit.isSuccess), 1);
      assert.equal((yield* projections.getPlan(author, planId))?.status, "completed");
    }),
  );
});
