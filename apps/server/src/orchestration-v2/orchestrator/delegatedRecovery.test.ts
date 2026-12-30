import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  layerOrchestratorOverSql,
  layerSql,
  setupWithWorkspace,
} from "../DelegatedCompletionDelivery.testkit.ts";
import * as EventSink from "../EventSink.ts";
import { rootTurnRunning } from "../ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import { makeDelegatedTaskLifecycleOracle } from "../testkit/delegatedTaskLifecycleOracle.ts";
import {
  commands,
  events,
  messageFixture,
  providerThreadFixture,
  turnItemFixture,
} from "../testkit/OrchestrationBuilders.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";

const lifecycleOracle = makeDelegatedTaskLifecycleOracle();
afterAll(lifecycleOracle.assertLegal);
const layerOrchestrator = layerOrchestratorOverSql(lifecycleOracle);
const layerTest = layerOrchestrator.pipe(Layer.provideMerge(layerSql));

const lockTimeout = new SqlError.SqlError({
  reason: new SqlError.LockTimeoutError({ cause: null }),
});

type Fixture = Effect.Success<ReturnType<typeof setupWithWorkspace>>;

const taskRow = ({ orchestrator, parentThreadId }: Fixture, taskId: string) =>
  Effect.map(orchestrator.getThreadRecords(parentThreadId, ["subagents"]), ({ subagents }) =>
    subagents.find((row) => row.id === taskId),
  );

/** Resolves once the live reactions settle `taskId` on its parent. */
const taskSettled = ({ sink, parentThreadId }: Fixture, taskId: string) =>
  sink.stream({ threadId: parentThreadId, eventType: "subagent.updated" }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "subagent.updated" &&
        event.payload.id === taskId &&
        event.payload.completedAt !== null,
    ),
    Stream.runHead,
    Effect.map(Option.isSome),
  );

const completeRun = Effect.fnUntraced(function* (
  { sink }: Fixture,
  run: OrchestrationV2Run,
  commandId?: CommandId,
) {
  const now = yield* DateTime.now;
  yield* sink.write({
    ...(commandId === undefined ? {} : { commandId }),
    events: [
      events.runUpdated({
        id: `event:${run.id}:completed:${commandId ?? "live"}`,
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      }),
    ],
  });
});

it.effect("startup finishes a timeout claim after its first scan fails", () =>
  Effect.gen(function* () {
    const fixture = yield* setupWithWorkspace();
    const { orchestrator, timeouts, request, delegate, setChildRun } = fixture;
    const task = yield* delegate(request("scan", "Batch", 1_000));
    yield* setChildRun(task.childThreadId!, "running");
    const [deadline] = yield* timeouts.deadlines;
    yield* TestClock.adjust(1_000);
    assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
    const { claimed } = timeouts;
    let scans = 0;
    Object.assign(timeouts, {
      claimed: Effect.suspend(() => (++scans <= 3 ? Effect.fail(lockTimeout) : claimed)),
    });

    yield* orchestrator.startTaskTimeouts;
    assert.equal(scans, 1);
    assert.isTrue(yield* timeouts.isClaimed(task.id));
    // The first retry waits 100 ms, then the schedule backs off by 200 ms and 400 ms.
    yield* TestClock.adjust(700);
    assert.equal(scans, 4);
    assert.deepEqual(yield* claimed, []);
    assert.equal((yield* taskRow(fixture, task.id))?.cancellationReason, "execution_timeout");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a claimed timeout stops the attempt that replaced the claimed one", () =>
  Effect.gen(function* () {
    const fixture = yield* setupWithWorkspace();
    const { orchestrator, projection, sink, timeouts, request, delegate, setChildRun } = fixture;
    const task = yield* delegate(request("swap", "Batch", 1_000));
    const child = task.childThreadId!;
    yield* setChildRun(child, "running");
    const [deadline] = yield* timeouts.deadlines;
    yield* TestClock.adjust(1_000);
    assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));

    const { runs, attempts } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts"]);
    const now = yield* DateTime.now;
    const replacement = {
      ...attempts.at(-1)!,
      id: RunAttemptId.make("attempt:swap:replacement"),
      attemptOrdinal: attempts.at(-1)!.attemptOrdinal + 1,
      providerTurnId: null,
      status: "running" as const,
      startedAt: now,
      completedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:swap:attempt"),
          type: "run-attempt.updated",
          threadId: child,
          runId: runs[0]!.id,
          occurredAt: now,
          payload: replacement,
        },
        events.runUpdated({
          id: "event:swap:run",
          threadId: child,
          runId: runs[0]!.id,
          occurredAt: now,
          payload: { ...runs[0]!, activeAttemptId: replacement.id },
        }),
        rootTurnRunning(child, replacement, 2, now),
      ],
    });

    yield* orchestrator.startTaskTimeouts;

    assert.isTrue(yield* projection.hasRunInterruptRequest(child, runs[0]!.id));
    const row = yield* taskRow(fixture, task.id);
    assert.equal(row?.cancelledRunId, runs[0]!.id);
    assert.equal(row?.cancellationReason, "execution_timeout");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an unreadable parent does not keep other wake groups from settling", () =>
  Effect.gen(function* () {
    const fixture = yield* setupWithWorkspace();
    const { orchestrator, group, request, delegate, setChildRun } = fixture;
    const task = yield* delegate(request("isolated"));
    yield* setChildRun(task.childThreadId!, "completed");
    const sql = yield* SqlClient.SqlClient;
    // Sorts ahead of the readable parent.
    yield* sql`INSERT INTO orchestration_v2_projection_wake_groups
      (parent_thread_id, parent_run_id, wake_group, state, member_task_ids_json, created_at, updated_at)
      VALUES (${ThreadId.make("thread:absent")}, ${RunId.make("run:absent")}, 'Lost', 'open',
        '["node:absent"]', '', '')`;
    yield* sql`UPDATE orchestration_v2_projection_subagents
      SET status = 'completed', payload_json = json_set(payload_json, '$.status', 'completed')
      WHERE subagent_id = ${task.id}`;

    yield* orchestrator.recoverDelegatedTasks;

    assert.equal((yield* group)?.state, "settled_notice_owed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a failed run reaction stream resumes and settles what ended during the outage", () =>
  Effect.gen(function* () {
    const failStream = yield* Deferred.make<never, EventSink.EventSinkStreamError>();
    const resumed: Array<number | undefined> = [];
    const layerFailingStream = Layer.effectDiscard(
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const { stream } = sink;
        Object.assign(sink, {
          stream: (input: Parameters<typeof stream>[0]) => {
            if (input?.eventType !== "run.updated" || input.threadId !== undefined)
              return stream(input);
            resumed.push(input.afterSequence);
            return resumed.length === 1
              ? stream(input).pipe(Stream.interruptWhen(Deferred.await(failStream)))
              : stream(input);
          },
        });
      }),
    ).pipe(Layer.provide(RuntimeLayer.layerEventSink));
    yield* Effect.gen(function* () {
      const fixture = yield* setupWithWorkspace();
      const { orchestrator, request, delegate } = fixture;
      const first = yield* delegate(request("before"));
      const second = yield* delegate(request("during", "Next"));
      const runOf = (threadId: ThreadId) =>
        Effect.map(orchestrator.getThreadRecords(threadId, ["runs"]), ({ runs }) => runs[0]!);
      yield* completeRun(fixture, yield* runOf(first.childThreadId!));
      assert.isTrue(yield* taskSettled(fixture, first.id));

      yield* Deferred.fail(
        failStream,
        new EventSink.EventSinkStreamError({ cause: "storage went away" }),
      );
      yield* completeRun(fixture, yield* runOf(second.childThreadId!));
      assert.isNull((yield* taskRow(fixture, second.id))?.completedAt);
      yield* TestClock.adjust("1 second");
      assert.isTrue(yield* taskSettled(fixture, second.id));
      assert.lengthOf(resumed, 2);
      assert.isAbove(resumed[1]!, resumed[0]!);
    }).pipe(
      Effect.provide(
        layerOrchestrator.pipe(Layer.provide(layerFailingStream), Layer.provideMerge(layerSql)),
      ),
    );
  }),
);

it.effect("the first roster of an older provider thread settles its waiting child", () =>
  Effect.gen(function* () {
    const fixture = yield* setupWithWorkspace();
    const { orchestrator, projection, sink, request, delegate } = fixture;
    const task = yield* delegate(request("roster"));
    const child = task.childThreadId!;
    const { runs, providerThreads } = yield* orchestrator.getThreadRecords(child, [
      "runs",
      "providerThreads",
    ]);
    const now = yield* DateTime.now;
    const providerThread = providerThreadFixture({
      ...providerThreads[0]!,
      createdAt: DateTime.subtract(now, { minutes: 1 }),
    });
    // The roster held before this process started, so no reaction saw it.
    yield* projection.apply({
      id: EventId.make("event:roster:held"),
      type: "provider-thread.updated",
      threadId: child,
      occurredAt: now,
      payload: {
        ...providerThread,
        pendingBackgroundTasks: [
          { taskId: "background-task", kind: "background_task", description: "Build" },
        ],
      },
    });
    yield* completeRun(fixture, runs[0]!, CommandId.make("command:runtime-reconcile:roster"));
    assert.isNull((yield* taskRow(fixture, task.id))?.completedAt);

    yield* sink.write({
      events: [
        {
          id: EventId.make("event:roster:finished"),
          type: "provider-thread.updated",
          threadId: child,
          occurredAt: now,
          payload: { ...providerThread, pendingBackgroundTasks: [] },
        },
      ],
    });
    assert.isTrue(yield* taskSettled(fixture, task.id));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("requeuing an unread steer that starts a follow-up holds the parent's lock", () =>
  Effect.gen(function* () {
    const fixture = yield* setupWithWorkspace();
    const { orchestrator, sink, parentThreadId, request, delegate, setChildRun, settle } = fixture;
    const task = yield* delegate(request("steered"));
    const child = task.childThreadId!;
    yield* settle(child, yield* setChildRun(child, "completed"));
    // Another thread's message binds no follow-up; the user's steer into its run would start one.
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("command:steered:unrelated"),
        messageId: MessageId.make("message:steered:unrelated"),
        threadId: child,
        text: "Unrelated work",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:unrelated"),
      }),
    );
    const run = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.at(-1)!;
    assert.isUndefined(run.delegatedTaskId);
    const now = yield* DateTime.now;
    const messageId = MessageId.make("message:steered:unread");
    yield* sink.write({
      events: [
        events.messageUpdated({
          id: "event:steered:message",
          runId: run.id,
          occurredAt: now,
          payload: messageFixture({
            id: messageId,
            threadId: child,
            runId: run.id,
            nodeId: run.rootNodeId,
            role: "user",
            text: "One more thing",
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
          }),
        }),
        events.turnItemUpdated({
          id: "event:steered:item",
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make("item:steered:unread"),
            threadId: child,
            runId: run.id,
            nodeId: run.rootNodeId,
            ordinal: 50,
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
            type: "user_message",
            messageId,
            inputIntent: "steer",
            text: "One more thing",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          }),
        }),
      ],
    });
    yield* completeRun(fixture, run, CommandId.make("command:runtime-reconcile:steered"));

    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const { commitCommand } = sink;
    const heldAtRequeue: Array<ReadonlyArray<ThreadId>> = [];
    Object.assign(sink, {
      commitCommand: (input: Parameters<typeof commitCommand>[0]) =>
        String(input.commandId).startsWith("command:unread-steer:")
          ? executor.activeKeys.pipe(
              Effect.tap((keys) => Effect.sync(() => heldAtRequeue.push(keys))),
              Effect.andThen(commitCommand(input)),
            )
          : commitCommand(input),
    });
    yield* orchestrator.recoverDelegatedTasks;

    assert.deepEqual(heldAtRequeue, [[parentThreadId, child]]);
    const requeued = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.at(-1)!;
    assert.equal(requeued.userMessageId, messageId);
    assert.isDefined(yield* taskRow(fixture, requeued.delegatedTaskId!));
  }).pipe(Effect.provide(layerTest)),
);
