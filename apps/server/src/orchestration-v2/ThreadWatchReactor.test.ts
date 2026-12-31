import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2RuntimeRequest,
  ProviderSessionId,
  type RunId,
  RuntimeRequestId,
  type RuntimeRequestKind,
  type ThreadId,
  type ThreadPullRequestWatch,
  TurnItemId,
} from "@hobotnica/contracts";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { SqlClient } from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { nextTurnSelectionHarness } from "./SteeringCompletion.testkit.ts";
import {
  commands,
  events,
  messageFixture,
  providerThreadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadWatchReactor from "./ThreadWatchReactor.ts";
import * as ThreadWatchStore from "./ThreadWatchStore.ts";
import {
  database,
  deliver,
  finish as finishRun,
  layerTest as layerWave,
  lifecycleOracle,
  modelSelection,
  request,
  seed,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

const environmentId = EnvironmentId.make("environment-watch");
const layerTest = ThreadWatchReactor.layer.pipe(
  Layer.provideMerge(ThreadWatchStore.layer),
  Layer.provide(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(layerWave),
);

type Seeded = Effect.Success<ReturnType<typeof seed>>;

const createdAt = "2026-01-01T00:00:00.000Z";
const linkTo = (threadId: ThreadId, title = "Wave parent") =>
  formatThreadLink({ environmentId, threadId }, title);

const watch = Effect.fnUntraced(function* (
  watcher: Seeded,
  target: Seeded,
  options: Partial<ThreadWatchStore.CreateThreadWatchInput> = {},
) {
  const store = yield* ThreadWatchStore.ThreadWatchStore;
  return yield* store.create({
    watchId: `watch:${watcher.threadId}:${target.threadId}`,
    watcherThreadId: watcher.threadId,
    targetThreadId: target.threadId,
    targetRunId: target.runId,
    createdAt,
    ...options,
  });
});

const handle = (event: OrchestrationV2DomainEvent) =>
  ThreadWatchReactor.ThreadWatchReactor.use((reactor) => reactor.handle(event));

const evaluate = (row: ThreadWatchStore.ThreadWatchRow) =>
  ThreadWatchReactor.ThreadWatchReactor.use((reactor) => reactor.evaluateWatch(row));

const stateOf = (row: ThreadWatchStore.ThreadWatchRow) =>
  ThreadWatchStore.ThreadWatchStore.use((store) =>
    Effect.map(store.getById(row.watchId), (stored) => Option.getOrThrow(stored).state),
  );

const latestRunEvent = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  return events.runUpdated({
    id: `event:replayed:${run.id}`,
    threadId,
    runId: run.id,
    occurredAt: yield* DateTime.now,
    payload: run,
  });
});

/** Starts the thread's latest run and gives it an assistant message. */
const say = Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.runUpdated({
        id: `event:${run.id}:started`,
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      }),
      events.messageUpdated({
        id: `event:${run.id}:report`,
        runId: run.id,
        occurredAt: now,
        payload: messageFixture({
          id: MessageId.make(`message:${run.id}:report`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
        }),
      }),
    ],
  });
});

/** Ends the thread's latest run and hands the reactor its event. */
const finish = Effect.fnUntraced(function* (
  threadId: ThreadId,
  status?: Parameters<typeof finishRun>[1],
) {
  yield* finishRun(threadId, status);
  yield* handle(yield* latestRunEvent(threadId));
});

/** Ends one run of the thread, whatever is queued behind it, and hands the reactor its event. */
const endTurn = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.find((candidate) => candidate.id === runId)!;
  const now = yield* DateTime.now;
  const event = events.runUpdated({
    id: `event:${run.id}:turn-ended`,
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...run, status: "completed", startedAt: run.startedAt ?? now, completedAt: now },
  });
  yield* sink.write({ events: [event] });
  yield* handle(event);
});

/** Ends every open run of the thread, oldest first, until none is left. */
const endTurns = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  for (const run of runs) {
    if (["completed", "failed", "interrupted", "cancelled"].includes(run.status)) continue;
    yield* endTurn(threadId, run.id);
  }
});

/** A watcher whose own turn has ended, so its wake groups can be delivered. */
const seedIdle = Effect.fnUntraced(function* (name: string) {
  const seeded = yield* seed(name);
  yield* finishRun(seeded.threadId);
  return seeded;
});

const send = Effect.fnUntraced(function* (
  threadId: ThreadId,
  name: string,
  options: { readonly freshContext?: true } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`command:${threadId}:${name}`),
      messageId: MessageId.make(`message:${threadId}:${name}`),
      threadId,
      text: name,
      ...options,
    }),
  );
  return (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
});

const now = Effect.map(DateTime.now, DateTime.formatIso);

const kinds = (sent: Effect.Success<ReturnType<typeof wakes>>) =>
  sent.map(({ source, run }) => [source.eventKind, run?.status]);

const wakes = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { messages, runs } = yield* orchestrator.getThreadRecords(threadId, ["messages", "runs"]);
  return messages.flatMap((message) =>
    message.notification?.source.kind === "thread_watch"
      ? [
          {
            text: message.text,
            outcome: message.notification.outcome,
            summary: message.notification.summary,
            source: message.notification.source,
            run: runs.find((run) => run.userMessageId === message.id),
          },
        ]
      : [],
  );
});

const delegate = Effect.fnUntraced(function* (parent: Seeded, task: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`delegate:${parent.threadId}:${task}`),
    parentThreadId: parent.threadId,
    parentRunId: parent.runId,
    parentNodeId: parent.rootNodeId,
    task,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
  return subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
});

/** Sends the target the wake its finished subagent owes it. */
const deliverTo = Effect.fnUntraced(function* (parent: Seeded) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
  yield* deliver(runs.find((run) => run.id === parent.runId)!);
});

const question = {
  id: "colour",
  header: "Colour",
  question: "Which colour should the button be?",
  options: [{ label: "Red", description: "Loud" }],
};

/** Commits a request on the thread's latest run, then hands the reactor its event. */
const block = Effect.fnUntraced(function* (
  threadId: ThreadId,
  kind: RuntimeRequestKind,
  options: {
    readonly name?: string;
    readonly status?: OrchestrationV2RuntimeRequest["status"];
    readonly questions?: ReadonlyArray<typeof question>;
  } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  const now = yield* DateTime.now;
  const status = options.status ?? "pending";
  const requestId = RuntimeRequestId.make(`request:${threadId}:${options.name ?? kind}`);
  const event = events.runtimeRequestUpdated({
    id: `event:${requestId}:${status}`,
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: requestId,
      nodeId: run.rootNodeId!,
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      status,
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("session:watch"),
      },
      createdAt: now,
      resolvedAt: status === "pending" ? null : now,
    },
  });
  const item = {
    id: TurnItemId.make(`item:${requestId}`),
    threadId,
    runId: run.id,
    nodeId: run.rootNodeId!,
    ordinal: 50,
    status: "waiting" as const,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    requestId,
  };
  yield* sink.write({
    events: [
      event,
      ...(status !== "pending"
        ? []
        : [
            events.turnItemUpdated({
              id: `event:${requestId}:item`,
              runId: run.id,
              occurredAt: now,
              payload:
                kind === "user_input"
                  ? turnItemFixture({
                      ...item,
                      type: "user_input_request",
                      questions: options.questions ?? [question],
                    })
                  : turnItemFixture({
                      ...item,
                      type: "approval_request",
                      requestKind: "command",
                      prompt: "rm -rf build",
                    }),
            }),
          ]),
    ],
  });
  yield* handle(event);
  return { event, requestId };
});

const awaitWake = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "message.updated" }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "message.updated" &&
        event.payload.notification?.source.kind === "thread_watch",
    ),
    Stream.runHead,
  );
});

const pullRequestKey = (number: number) => ({
  host: "github.com",
  repository: "owner/repo",
  number,
});

/** Links a pull request the thread's agent watches; until it is first read, its checks may be pending. */
const linkPullRequest = Effect.fnUntraced(function* (
  threadId: ThreadId,
  number: number,
  until?: "merged",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const url = `https://github.com/owner/repo/pull/${number}`;
  yield* orchestrator.dispatch({
    type: "thread.pull-request.link",
    commandId: CommandId.make(`link:${threadId}:${number}`),
    threadId,
    ...pullRequestKey(number),
    url,
    source: "agent",
  });
  yield* orchestrator.dispatch({
    type: "thread.pull-request.watch",
    commandId: CommandId.make(`watch-pr:${threadId}:${number}`),
    threadId,
    ...pullRequestKey(number),
    watching: true,
    checksPending: true,
    ...(until === undefined ? {} : { until }),
  });
  return url;
});

/** Records what the host said of a watched pull request, and hands the reactor its event. */
const readPullRequest = Effect.fnUntraced(function* (
  threadId: ThreadId,
  number: number,
  read: Pick<ThreadPullRequestWatch, "checksPending"> | null,
  wake?: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
  const watched = thread.pullRequests!.find((link) => link.number === number)!.watch!;
  const { storedEvents } = yield* orchestrator.dispatch({
    type: "thread.pull-request-watch.sync",
    commandId: CommandId.make(`read-pr:${threadId}:${number}:${read?.checksPending ?? "ended"}`),
    threadId,
    ...pullRequestKey(number),
    startedAt: watched.startedAt,
    watch: read === null ? null : { ...watched, ...read },
    ...(wake === undefined
      ? {}
      : {
          wake: {
            messageId: MessageId.make(`message:${threadId}:pr-wake:${number}`),
            text: wake,
            notification: { source: { kind: "monitor" }, outcome: "failed", summary: wake },
          },
        }),
  });
  assert.equal(storedEvents[0]!.event.type, "thread.pull-request-link-updated");
  if (wake === undefined) assert.lengthOf(storedEvents, 1);
  for (const { event } of storedEvents) yield* handle(event);
});

/** Replaces the work the thread's provider runs in the background, and hands the reactor its event. */
const setBackgroundTasks = Effect.fnUntraced(function* (
  threadId: ThreadId,
  pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { providerThreads } = yield* orchestrator.getThreadRecords(threadId, ["providerThreads"]);
  const event = events.providerThreadUpdated({
    id: `event:${threadId}:tasks:${pendingBackgroundTasks.length}`,
    threadId,
    occurredAt: yield* DateTime.now,
    payload: providerThreadFixture({ ...providerThreads[0]!, pendingBackgroundTasks }),
  });
  yield* sink.write({ events: [event] });
  yield* handle(event);
});

/** Gives the thread's latest run an assistant message with the turn item that holds it. */
const report = Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
  yield* say(threadId, text);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  const now = yield* DateTime.now;
  const itemId = TurnItemId.make(`item:${run.id}:report`);
  yield* sink.write({
    events: [
      events.turnItemUpdated({
        id: `event:${itemId}`,
        runId: run.id,
        occurredAt: now,
        payload: turnItemFixture({
          id: itemId,
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          ordinal: 60,
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: MessageId.make(`message:${run.id}:report`),
          text,
          streaming: false,
        }),
      }),
    ],
  });
  return itemId;
});

/** Pauses the reactor's group reads, for races between a delivery and its watcher. */
const layerGated = (gate: {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}) =>
  Layer.fresh(ThreadWatchReactor.layer).pipe(
    Layer.provide(
      Layer.effect(
        ThreadWatchStore.ThreadWatchStore,
        Effect.map(ThreadWatchStore.ThreadWatchStore, (store) => ({
          ...store,
          listByWatcherGroup: (watcherThreadId: ThreadId, wakeGroup: string) =>
            Deferred.succeed(gate.entered, undefined).pipe(
              Effect.andThen(Deferred.await(gate.release)),
              Effect.andThen(store.listByWatcherGroup(watcherThreadId, wakeGroup)),
            ),
        })),
      ),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );

/** Sends an agent's message to a thread that may be idle. */
const sendUnwatched = Effect.fnUntraced(function* (
  sender: Seeded,
  threadId: ThreadId,
  name: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`command:${threadId}:${name}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${name}`),
      text: name,
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: sender.threadId,
    }),
  );
});

/** Queues a message behind the target's active run, as an agent's watched send does. */
const sendQueued = Effect.fnUntraced(function* (
  sender: Seeded,
  threadId: ThreadId,
  name: string,
  options: { readonly freshContext?: true } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`command:${threadId}:${name}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${name}`),
      text: name,
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: sender.threadId,
      explicitQueue: true,
      ...options,
    }),
  );
  const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  assert.equal(run.status, "queued");
  return run;
});

it.layer(layerTest)("thread watches", (it) => {
  it.effect("do not pass on an earlier run's blockers to the watcher of a queued one", () =>
    Effect.gen(function* () {
      const chief = yield* seed("queued-chief");
      const other = yield* seed("queued-other");
      const target = yield* seed("queued-target");
      const before = yield* block(target.threadId, "user_input", { name: "before" });
      const child = yield* delegate(target, "earlier work");
      const queued = yield* sendQueued(chief, target.threadId, "next mission");
      const row = yield* watch(chief, target, { targetRunId: queued.id });
      yield* evaluate(row);
      yield* handle(before.event);
      yield* block(child, "command");
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      assert.equal(yield* stateOf(row), "active");

      // The same events do reach a watcher of the run they belong to.
      yield* watch(other, target);
      yield* handle(before.event);
      assert.deepEqual(kinds(yield* wakes(other.threadId)), [["blocked", "queued"]]);
    }),
  );

  it.effect("leave the wake about one mission's blocker alone when another's is evaluated", () =>
    Effect.gen(function* () {
      const chief = yield* seed("both-chief");
      const target = yield* seed("both-target");
      yield* watch(chief, target, { watchId: "watch:both:active" });
      const { requestId } = yield* block(target.threadId, "command");
      const queued = yield* sendQueued(chief, target.threadId, "next mission");
      const row = yield* watch(chief, target, {
        watchId: "watch:both:queued",
        targetRunId: queued.id,
      });
      yield* evaluate(row);
      const [wake, ...others] = yield* wakes(chief.threadId);
      assert.lengthOf(others, 0);
      assert.equal(wake!.source.requestId, requestId);
      assert.equal(wake!.run?.status, "queued");
    }),
  );

  it.effect("settle a finished mission while an unrelated fresh one runs", () =>
    Effect.gen(function* () {
      const chief = yield* seed("fresh-chief");
      const target = yield* seed("fresh-target");
      const worker = yield* seed("fresh-worker");
      const row = yield* watch(chief, target);
      yield* say(target.threadId, "Mission done.");
      yield* finishRun(target.threadId);
      yield* TestClock.adjust("1 minute");
      yield* send(target.threadId, "unrelated", { freshContext: true });
      yield* say(target.threadId, "Unrelated answer.");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const fresh = (yield* orchestrator.getThreadRecords(target.threadId, ["runs"])).runs.at(-1)!;
      // Everything the later mission waits for stays its own.
      const later = { threadId: target.threadId, runId: fresh.id, rootNodeId: fresh.rootNodeId! };
      yield* delegate(later, "unrelated subtask");
      yield* orchestrator.dispatch(request(later, "unrelated-wave", "all_settled", 1));
      yield* TestClock.adjust("1 second");
      yield* watch(target, worker, { createdAt: yield* now });
      yield* block(target.threadId, "user_input");

      yield* evaluate(row);
      const [wake, ...others] = yield* wakes(chief.threadId);
      assert.lengthOf(others, 0);
      assert.equal(wake!.source.eventKind, "settled");
      assert.equal(wake!.outcome, "completed");
      assert.include(wake!.text, "Final message: Mission done.");
      assert.equal(yield* stateOf(row), "settled_delivered");
    }),
  );

  it.effect("keep waiting for a mission's own subagent and watch across a fresh one", () =>
    Effect.gen(function* () {
      const chief = yield* seed("held-chief");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const holds of ["subagent", "watch", "wave"] as const) {
        const target = yield* seed(`held-by-${holds}`);
        const row = yield* watch(chief, target);
        yield* say(target.threadId, "Started it.");
        yield* TestClock.adjust("1 second");
        if (holds === "subagent") yield* delegate(target, "own subtask");
        // No seat has launched, so only the wave itself shows there is work left.
        else if (holds === "wave")
          yield* orchestrator.dispatch(request(target, "own-wave", "all_settled", 1));
        else yield* watch(target, yield* seed("held-worker"), { createdAt: yield* now });
        yield* TestClock.adjust("1 second");
        yield* finishRun(target.threadId);
        yield* TestClock.adjust("1 second");
        yield* send(target.threadId, "unrelated", { freshContext: true });
        yield* say(target.threadId, "Unrelated answer.");
        yield* evaluate(row);
        assert.equal(yield* stateOf(row), "active", holds);
      }
      assert.lengthOf(yield* wakes(chief.threadId), 0);
    }),
  );

  it.effect("wait for work the same conversation left open before the watched message", () =>
    Effect.gen(function* () {
      const chief = yield* seed("addendum-chief");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const freshContext of [false, true]) {
        for (const left of ["subagent", "wave", "command", "pull request", "nothing"] as const) {
          const name = `addendum ${left} ${freshContext}`;
          const target = yield* seed(name);
          const { threadId } = target;
          yield* say(threadId, "Started it.");
          yield* TestClock.adjust("1 second");
          if (left === "subagent") yield* delegate(target, "own subtask");
          else if (left === "wave")
            yield* orchestrator.dispatch(request(target, "own-wave", "all_settled", 1));
          else if (left === "command")
            yield* setBackgroundTasks(threadId, [
              { taskId: "tests", kind: "command", awaited: true, runId: target.runId },
            ]);
          else if (left === "pull request") yield* linkPullRequest(threadId, 7);
          else {
            const child = yield* delegate(target, "finished subtask");
            yield* finishRun(child);
            yield* deliverTo(target);
          }
          yield* TestClock.adjust("1 second");
          yield* endTurns(threadId);
          yield* TestClock.adjust("1 minute");
          const addendum = yield* send(
            threadId,
            "addendum",
            freshContext ? { freshContext: true } : {},
          );
          const row = yield* watch(chief, target, { targetRunId: addendum.id });
          yield* say(threadId, "Noted.");
          yield* TestClock.adjust("1 second");
          yield* finish(threadId);
          assert.equal(
            yield* stateOf(row),
            freshContext || left === "nothing" ? "settled_delivered" : "active",
            name,
          );
        }
      }
      const sent = yield* wakes(chief.threadId);
      assert.lengthOf(sent, 6);
      for (const wake of sent) assert.include(wake.text, "Final message: Noted.");
    }),
  );

  it.effect(
    "report the last wake of the work a watched message joined, never what came before",
    () =>
      Effect.gen(function* () {
        const chief = yield* seed("joined-chief");
        const merged = "Both are merged.";
        const cases = [
          { status: "completed", answer: merged, childEnds: "after" },
          { status: "completed", answer: merged, childEnds: "before" },
          { status: "completed", answer: " ", childEnds: "after" },
          { status: "failed", answer: " ", childEnds: "after" },
        ] as const;
        for (const [index, { status, answer, childEnds }] of cases.entries()) {
          const target = yield* seed(`joined-${index}`);
          const { threadId } = target;
          yield* say(threadId, "Delegated it.");
          yield* TestClock.adjust("1 second");
          const child = yield* delegate(target, "subtask");
          yield* finishRun(threadId);
          if (childEnds === "before") yield* finishRun(child);
          yield* TestClock.adjust("1 minute");
          const addendum = yield* send(threadId, "addendum");
          const row = yield* watch(chief, target, { targetRunId: addendum.id });
          yield* say(threadId, " ");
          yield* finish(threadId, status);
          assert.equal(yield* stateOf(row), "active");

          if (childEnds === "after") {
            // The joined work's blockers reach the watcher too.
            const { requestId } = yield* block(child, "command");
            assert.equal((yield* wakes(chief.threadId)).at(-1)!.source.requestId, requestId);
            yield* block(child, "command", { status: "resolved" });
            yield* TestClock.adjust("1 minute");
            yield* finish(child);
          }
          assert.equal(yield* stateOf(row), "active");
          yield* deliverTo(target);
          yield* evaluate(row);
          assert.equal(yield* stateOf(row), "active");
          yield* say(threadId, answer);
          yield* finish(threadId, status);
          const wake = (yield* wakes(chief.threadId)).at(-1)!;
          assert.equal(yield* stateOf(row), "settled_delivered");
          assert.include(wake.text, `status ${status}`);
          assert.notInclude(wake.text, "Delegated it.");
          if (answer === merged) assert.include(wake.text, `Final message: ${merged}`);
          else assert.notInclude(wake.text, "Final message");
        }
      }),
  );

  it.effect("send one wake when a crash comes between it and settling its watches", () =>
    Effect.gen(function* () {
      const chief = yield* seed("crash-chief");
      const target = yield* seed("crash-target");
      const rows = [
        yield* watch(chief, target, { watchId: "watch:crash:launch" }),
        yield* watch(chief, target, { watchId: "watch:crash:steer" }),
      ];
      yield* finishRun(target.threadId);
      const marked: Array<ReadonlyArray<string>> = [];
      const layerCrashing = Layer.fresh(ThreadWatchReactor.layer).pipe(
        Layer.provide(
          Layer.effect(
            ThreadWatchStore.ThreadWatchStore,
            Effect.map(ThreadWatchStore.ThreadWatchStore, (store) => ({
              ...store,
              markManyDelivered: (watchIds: ReadonlyArray<string>) => {
                marked.push(watchIds);
                return Effect.die("the server stopped");
              },
            })),
          ),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      );
      yield* evaluate(rows[0]!).pipe(Effect.provide(layerCrashing));
      assert.deepEqual(
        marked.map((watchIds) => watchIds.toSorted()),
        [["watch:crash:launch", "watch:crash:steer"]],
      );
      assert.lengthOf(yield* wakes(chief.threadId), 1);
      assert.deepEqual(yield* Effect.forEach(rows, stateOf), ["active", "active"]);

      // Recovery may start from either watch.
      yield* evaluate(rows[1]!);
      yield* evaluate(rows[0]!);
      assert.lengthOf(yield* wakes(chief.threadId), 1);
      assert.deepEqual(yield* Effect.forEach(rows, stateOf), [
        "settled_delivered",
        "settled_delivered",
      ]);
    }),
  );

  it.effect("name one thread, not a count, when a group watched only its runs", () =>
    Effect.gen(function* () {
      const chief = yield* seed("single-chief");
      const target = yield* seed("single-target");
      const wakeGroup = "single";
      yield* watch(chief, target, { watchId: "watch:single:1", wakeGroup });
      yield* finish(target.threadId, "failed");
      const second = yield* send(target.threadId, "again");
      yield* watch(chief, target, {
        watchId: "watch:single:2",
        targetRunId: second.id,
        wakeGroup,
      });
      yield* say(target.threadId, "Done.");
      yield* finish(target.threadId);
      yield* finish(chief.threadId);
      const [wake, ...others] = yield* wakes(chief.threadId);
      assert.lengthOf(others, 0);
      assert.equal(wake!.summary, 'Thread "Wave parent" settled');
      assert.include(
        wake!.text,
        `Watched thread ${linkTo(target.threadId)} in wake group "single" settled.`,
      );
      assert.notInclude(wake!.text, "watched threads");
      assert.include(wake!.text, `Run ${target.runId}: failed.`);
      assert.include(wake!.text, `Run ${second.id}: completed. Final message: Done.`);
      assert.deepEqual(wake!.source.targetThreadIds, [target.threadId]);
    }),
  );

  it.effect("keep one result's Markdown and name the item that holds all of it", () =>
    Effect.gen(function* () {
      const markdown = "Shipped:\n\n- first\n- second\n\n```sh\nvp test\n```";
      for (const wakeGroup of [null, "solo"]) {
        for (const text of [markdown, `${markdown}\n${"é".repeat(4000)}`]) {
          const chief = yield* seedIdle(`markdown-chief-${wakeGroup}-${text.length}`);
          const target = yield* seed(`markdown-target-${wakeGroup}-${text.length}`);
          yield* watch(chief, target, { wakeGroup });
          const itemId = yield* report(target.threadId, text);
          yield* finish(target.threadId);
          const [wake, ...others] = yield* wakes(chief.threadId);
          assert.lengthOf(others, 0);
          assert.include(wake!.text, linkTo(target.threadId));
          assert.include(wake!.text, "settled with status completed.");
          if (wakeGroup !== null) assert.include(wake!.text, `in wake group "${wakeGroup}"`);
          assert.include(wake!.text, `Final message: ${markdown}`);
          assert.include(wake!.text, `threadId ${target.threadId}, itemId ${itemId}.`);
          assert.isAtMost(Buffer.byteLength(wake!.text), 4096);
        }
      }
    }),
  );

  it.effect("send no group wake to a watcher deleted during its delivery", () =>
    Effect.gen(function* () {
      const gate = {
        entered: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const chief = yield* seedIdle("race-chief");
        const target = yield* seed("race-target");
        const row = yield* watch(chief, target, { wakeGroup: "race" });
        yield* finishRun(target.threadId);
        const delivery = yield* Effect.forkChild(evaluate(row));
        yield* Deferred.await(gate.entered);
        const { storedEvents } = yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("command:race-chief:delete"),
          threadId: chief.threadId,
        });
        const deletion = yield* Effect.forkChild(
          handle(storedEvents.find(({ event }) => event.type === "thread.deleted")!.event),
          { startImmediately: true },
        );
        assert.equal(yield* stateOf(row), "active");
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(delivery);
        yield* Fiber.join(deletion);
        assert.equal(yield* stateOf(row), "cancelled");
        assert.lengthOf(yield* wakes(chief.threadId), 0);
      }).pipe(Effect.provide(layerGated(gate)));
    }),
  );

  it.effect("send nothing for a group whose watches ended while it was read", () =>
    Effect.gen(function* () {
      const gate = {
        entered: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      yield* Effect.gen(function* () {
        const store = yield* ThreadWatchStore.ThreadWatchStore;
        const chief = yield* seedIdle("empty-chief");
        const target = yield* seed("empty-target");
        const row = yield* watch(chief, target, { wakeGroup: "empty" });
        yield* finishRun(target.threadId);
        const delivery = yield* Effect.forkChild(evaluate(row));
        yield* Deferred.await(gate.entered);
        yield* store.cancel(row.watchId, createdAt);
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(delivery);
        assert.lengthOf(yield* wakes(chief.threadId), 0);
      }).pipe(Effect.provide(layerGated(gate)));
    }),
  );

  it.effect("wake the watcher once the target and its subagents settle", () =>
    Effect.gen(function* () {
      const chief = yield* seed("settle-chief");
      const target = yield* seed("settle-target");
      const row = yield* watch(chief, target);
      yield* handle(yield* latestRunEvent(target.threadId));
      assert.lengthOf(yield* wakes(chief.threadId), 0);

      const child = yield* delegate(target, "build it");
      yield* finish(target.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 0);

      // The child's result wakes the target, which then has the last word.
      yield* finish(child);
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      yield* deliverTo(target);
      yield* say(target.threadId, "Everything is built.");
      yield* finish(target.threadId);

      const [wake, ...others] = yield* wakes(chief.threadId);
      assert.lengthOf(others, 0);
      assert.include(wake!.text, linkTo(target.threadId));
      assert.include(wake!.text, "status completed");
      assert.include(wake!.text, "Everything is built.");
      assert.equal(wake!.outcome, "completed");
      assert.deepEqual(wake!.source, {
        kind: "thread_watch",
        watchId: row.watchId,
        targetThreadId: target.threadId,
        eventKind: "settled",
      });
      assert.equal(yield* stateOf(row), "settled_delivered");
    }),
  );

  it.effect("recheck the target when its subagent's own events arrive", () =>
    Effect.gen(function* () {
      const chief = yield* seed("ancestor-chief");
      const target = yield* seed("ancestor-target");
      yield* watch(chief, target);
      const child = yield* delegate(target, "nested");
      yield* finishRun(target.threadId);
      yield* finishRun(child);
      yield* deliverTo(target);
      yield* finishRun(target.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      yield* handle(yield* latestRunEvent(child));
      assert.lengthOf(yield* wakes(chief.threadId), 1);
    }),
  );

  it.effect("wait for a structured result the target owes, then send it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("output-chief");
      const target = yield* seed("output-target");
      yield* finishRun(target.threadId);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:output-target:ask"),
          messageId: MessageId.make("message:output-target:ask"),
          threadId: target.threadId,
          text: "Return a verdict",
          outputSchema: { type: "object" },
        }),
      );
      const { runs } = yield* orchestrator.getThreadRecords(target.threadId, ["runs"]);
      const asked = runs.at(-1)!;
      const row = yield* watch(chief, target, { targetRunId: asked.id });
      yield* finish(target.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 0);

      yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make("command:output-target:submit"),
        threadId: target.threadId,
        runId: asked.id,
        value: { verdict: "ship", notes: "x".repeat(9000) },
      });
      yield* evaluate(row);
      const [wake] = yield* wakes(chief.threadId);
      assert.include(wake!.text, 'Structured output: {"verdict":"ship"');
      // `hobotnica_thread_read` returns no structured output.
      assert.isTrue(
        wake!.text.endsWith(
          `Read more with hobotnica_thread_wait, threadId ${target.threadId}, runId ${asked.id}.`,
        ),
      );
      assert.notInclude(wake!.text, "hobotnica_thread_read");
      assert.isAtMost(Buffer.byteLength(wake!.text), 4096);
    }),
  );

  it.effect("do not wait for the target's pull request watch, and name the pull request", () =>
    Effect.gen(function* () {
      const chief = yield* seed("pr-chief");
      const target = yield* seed("pr-target");
      yield* watch(chief, target);
      const url = yield* linkPullRequest(target.threadId, 7);
      // Once its checks finished, the watch stays on for whatever a person does next.
      yield* readPullRequest(target.threadId, 7, { checksPending: false });
      yield* setBackgroundTasks(target.threadId, [
        { taskId: "pull-request-watch:github.com/owner/repo#7", kind: "monitor" },
      ]);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const shell = yield* orchestrator.getThreadShell(target.threadId);
      assert.isDefined(shell?.pullRequests?.[0]?.watch);
      yield* finish(target.threadId);
      const [wake] = yield* wakes(chief.threadId);
      assert.include(wake!.text, url);
    }),
  );

  it.effect("wait for a pull request watch the target awaits, however it ends", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("awaited-pr-chief");
      const task = {
        taskId: "pull-request-watch:github.com/owner/repo#7",
        kind: "monitor" as const,
        awaited: true as const,
      };
      /** Runs a command that ends the watch, and hands the reactor the event it must react to. */
      const end = (
        command: Parameters<typeof orchestrator.dispatch>[0],
        type: OrchestrationV2DomainEvent["type"],
      ) =>
        Effect.gen(function* () {
          const { storedEvents } = yield* orchestrator.dispatch(command);
          yield* handle(storedEvents.find(({ event }) => event.type === type)!.event);
        });
      for (const how of ["checked", "unread", "unwatched", "settled", "provider-task"] as const) {
        const target = yield* seed(`awaited-pr-${how}`);
        const { threadId } = target;
        const row = yield* watch(chief, target);
        yield* say(threadId, "Opened it.");
        if (how === "provider-task") yield* setBackgroundTasks(threadId, [task]);
        else yield* linkPullRequest(threadId, 7, how === "unwatched" ? "merged" : undefined);
        // Its checks are done, but the agent said it merges the pull request itself.
        if (how === "unwatched") yield* readPullRequest(threadId, 7, { checksPending: false });
        yield* finish(threadId);
        yield* evaluate(row);
        assert.equal(yield* stateOf(row), "active", how);

        if (how === "checked") yield* readPullRequest(threadId, 7, { checksPending: false });
        else if (how === "unread") yield* readPullRequest(threadId, 7, null);
        else if (how === "provider-task") yield* setBackgroundTasks(threadId, []);
        else if (how === "settled")
          yield* end(
            {
              type: "thread.settle",
              commandId: CommandId.make(`command:${threadId}:settle`),
              threadId,
            },
            "thread.settled",
          );
        else
          yield* end(
            {
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`command:${threadId}:unwatch`),
              threadId,
              ...pullRequestKey(7),
              watching: false,
            },
            "thread.pull-request-synced",
          );
        assert.equal(yield* stateOf(row), "settled_delivered", how);
      }
      assert.lengthOf(yield* wakes(chief.threadId), 5);
    }),
  );

  it.effect("wait for the fix of an awaited pull request across an unrelated turn", () =>
    Effect.gen(function* () {
      const chief = yield* seed("pr-fix-chief");
      for (const openedBy of ["mission", "earlier run"] as const) {
        const target = yield* seed(`pr-fix-${openedBy}`);
        const { threadId } = target;
        yield* say(threadId, "Opened it.");
        yield* TestClock.adjust("1 second");
        yield* linkPullRequest(threadId, 7);
        yield* TestClock.adjust("1 second");
        let targetRunId = target.runId;
        if (openedBy === "earlier run") {
          yield* finish(threadId);
          yield* TestClock.adjust("1 minute");
          targetRunId = (yield* send(threadId, "addendum")).id;
          yield* say(threadId, "Noted.");
          yield* TestClock.adjust("1 second");
        }
        const row = yield* watch(chief, target, { targetRunId });
        yield* finish(threadId);
        yield* TestClock.adjust("1 minute");
        yield* send(threadId, "unrelated");
        yield* say(threadId, "Unrelated answer.");
        yield* TestClock.adjust("1 second");
        yield* finish(threadId);
        assert.equal(yield* stateOf(row), "active", openedBy);

        yield* TestClock.adjust("1 minute");
        yield* readPullRequest(threadId, 7, { checksPending: false }, "Checks failed on #7");
        yield* evaluate(row);
        assert.equal(yield* stateOf(row), "active", openedBy);
        yield* say(threadId, "The checks are fixed.");
        yield* TestClock.adjust("1 second");
        yield* finish(threadId);
        assert.equal(yield* stateOf(row), "settled_delivered", openedBy);
        const wake = (yield* wakes(chief.threadId)).at(-1)!;
        assert.include(wake.text, "Final message: The checks are fixed.");
      }
      assert.lengthOf(yield* wakes(chief.threadId), 2);
    }),
  );

  it.effect("keep whole recovery ids within the limit however long they are", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      // The link percent-encodes each of these three-byte characters into nine.
      for (const length of [250, 680]) {
        for (const wakeGroup of [null, "long"]) {
          for (const body of ["message", "output", "two runs"] as const) {
            const chief = yield* seedIdle(`long-chief-${length}-${wakeGroup}-${body}`);
            const target = yield* seed(`${wakeGroup}-${body}-${"語".repeat(length)}`);
            const { threadId } = target;
            yield* linkPullRequest(threadId, 7);
            yield* readPullRequest(threadId, 7, { checksPending: false });
            const text = "é".repeat(4000);
            let ids = `threadId ${threadId}`;
            if (body === "output") {
              yield* finishRun(threadId);
              yield* orchestrator.dispatch(
                commands.messageDispatch({
                  commandId: CommandId.make(`command:${threadId}:ask`),
                  messageId: MessageId.make(`message:${threadId}:ask`),
                  threadId,
                  text: "Return a verdict",
                  outputSchema: { type: "object" },
                }),
              );
              const asked = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
              yield* watch(chief, target, { wakeGroup, targetRunId: asked.id });
              yield* orchestrator.dispatch({
                type: "run.output.submit",
                commandId: CommandId.make(`command:${threadId}:submit`),
                threadId,
                runId: asked.id,
                value: { text },
              });
              if (length === 250) ids += `, runId ${asked.id}`;
            } else {
              yield* watch(chief, target, { wakeGroup });
              const itemId = yield* report(threadId, text);
              if (body === "message" && length === 250) ids += `, itemId ${itemId}`;
            }
            if (body === "two runs") {
              yield* finishRun(threadId);
              const second = yield* send(threadId, "again");
              yield* watch(chief, target, {
                wakeGroup,
                watchId: `watch:${threadId}:again`,
                targetRunId: second.id,
              });
            }
            yield* finish(threadId);
            const [wake, ...others] = yield* wakes(chief.threadId);
            assert.lengthOf(others, 0);
            assert.isAtMost(Buffer.byteLength(wake!.text, "utf8"), 4096);
            assert.include(wake!.text, `${ids}.`);
            assert.include(wake!.text, "settled");
            if (body !== "two runs") {
              assert.include(wake!.text, "settled with status completed.");
              assert.include(
                wake!.text,
                body === "output" ? 'Structured output: {"text":"é' : "Final message: é",
              );
            }
          }
        }
      }
    }),
  );

  it.effect("report a failed or interrupted target as such", () =>
    Effect.gen(function* () {
      const chief = yield* seed("outcome-chief");
      for (const [status, outcome] of [
        ["failed", "failed"],
        ["interrupted", "cancelled"],
      ] as const) {
        const target = yield* seed(`outcome-${status}`);
        yield* watch(chief, target);
        yield* finish(target.threadId, status);
        const wake = (yield* wakes(chief.threadId)).at(-1)!;
        assert.include(wake.text, `status ${status}`);
        assert.equal(wake.outcome, outcome);
      }
    }),
  );

  it.effect("do not credit a watched run that never started with an earlier run's result", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("unstarted-chief");
      const target = yield* seed("unstarted-target");
      yield* say(target.threadId, "An earlier answer.");
      yield* finishRun(target.threadId);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:unstarted-target:follow-up"),
          messageId: MessageId.make("message:unstarted-target:follow-up"),
          threadId: target.threadId,
          text: "Follow up",
        }),
      );
      const { runs } = yield* orchestrator.getThreadRecords(target.threadId, ["runs"]);
      assert.isNull(runs.at(-1)!.startedAt);
      yield* watch(chief, target, { targetRunId: runs.at(-1)!.id });
      yield* finish(target.threadId, "failed");
      const [wake] = yield* wakes(chief.threadId);
      assert.equal(wake!.outcome, "failed");
      assert.notInclude(wake!.text, "An earlier answer.");
    }),
  );

  it.effect("wait for a pending restart continuation and settle once it is declined", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const chief = yield* seed("restart-chief");
      const target = yield* seed("restart-target");
      yield* watch(chief, target);
      yield* outbox.enqueue([
        {
          id: `effect:restart-continuation:${target.runId}`,
          commandId: CommandId.make("command:restart-target:continue"),
          threadId: target.threadId,
          request: { type: "provider-runtime.continue", sourceRunId: target.runId },
        },
      ]);
      yield* finish(target.threadId, "interrupted");
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      const cancelled = yield* outbox.cancelUnsettled({
        threadId: target.threadId,
        effectTypes: ["provider-runtime.continue"],
        reason: "declined",
      });
      yield* outbox.signalCancellations(cancelled);
      yield* awaitWake(chief.threadId);
      assert.include((yield* wakes(chief.threadId))[0]!.text, "status interrupted");
    }),
  );

  it.effect("queue behind the watcher's active turn instead of steering it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("queue-chief");
      const target = yield* seed("queue-target");
      yield* watch(chief, target);
      const before = (yield* orchestrator.getThreadRecords(chief.threadId, ["runs"])).runs;
      yield* finish(target.threadId);
      const [wake] = yield* wakes(chief.threadId);
      assert.equal(wake!.run?.status, "queued");
      const after = (yield* orchestrator.getThreadRecords(chief.threadId, ["runs"])).runs;
      assert.deepEqual(after.slice(0, before.length), before);
      assert.lengthOf(after, before.length + 1);
    }),
  );

  it.effect("wake for the target's question once and stay active for its settlement", () =>
    Effect.gen(function* () {
      const chief = yield* seed("question-chief");
      const target = yield* seed("question-target");
      const row = yield* watch(chief, target);
      const { event, requestId } = yield* block(target.threadId, "user_input");
      yield* handle(event);
      yield* evaluate(row);
      const [wake, ...others] = yield* wakes(chief.threadId);
      assert.lengthOf(others, 0);
      for (const part of [
        linkTo(target.threadId),
        requestId,
        question.question,
        "hobotnica_pending_request action respond",
      ]) {
        assert.include(wake!.text, part);
      }
      assert.deepEqual(wake!.source, {
        kind: "thread_watch",
        watchId: row.watchId,
        targetThreadId: target.threadId,
        eventKind: "blocked",
        requestId,
        requestKind: "user_input",
      });
      assert.equal(wake!.outcome, "updated");
      assert.equal(yield* stateOf(row), "active");

      yield* block(target.threadId, "user_input", { status: "resolved" });
      yield* finish(target.threadId);
      assert.equal((yield* wakes(chief.threadId)).at(-1)!.source.eventKind, "settled");
      assert.equal(yield* stateOf(row), "settled_delivered");
    }),
  );

  it.effect(
    "keep an oversized question within the wake's limit and point at the full request",
    () =>
      Effect.gen(function* () {
        const chief = yield* seed("large-chief");
        const target = yield* seed("large-target");
        yield* watch(chief, target);
        yield* block(target.threadId, "user_input", {
          questions: Array.from({ length: 12 }, (_, index) => ({
            ...question,
            id: `question-${index}`,
            question: "é".repeat(600),
          })),
        });
        const [wake] = yield* wakes(chief.threadId);
        assert.isAtMost(Buffer.byteLength(wake!.text), 4096);
        assert.include(wake!.text, "hobotnica_pending_request action read");
        assert.include(wake!.text, "hobotnica_pending_request action respond");
      }),
  );

  it.effect("say that an approval on the target needs a person", () =>
    Effect.gen(function* () {
      const chief = yield* seed("approval-chief");
      const target = yield* seed("approval-target");
      yield* watch(chief, target);
      yield* block(target.threadId, "command");
      yield* block(target.threadId, "auth_refresh");
      const sent = yield* wakes(chief.threadId);
      const approval = sent.find((wake) => wake.source.requestKind === "command");
      const signIn = sent.find((wake) => wake.source.requestKind === "auth_refresh");
      assert.include(approval!.text, "rm -rf build");
      for (const wake of [approval, signIn]) {
        assert.include(wake!.text, "requires human action");
        assert.notInclude(wake!.text, "action respond");
      }
      assert.include(signIn!.text, "new sign-in");
    }),
  );

  it.effect("wake for a subagent's approval but leave its question to the target", () =>
    Effect.gen(function* () {
      const chief = yield* seed("descendant-chief");
      const target = yield* seed("descendant-target");
      const row = yield* watch(chief, target);
      const child = yield* delegate(target, "risky work");
      yield* block(child, "user_input");
      yield* evaluate(row);
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      yield* block(child, "command");
      const [wake] = yield* wakes(chief.threadId);
      assert.include(wake!.text, `hobotnica-thread://v2/${environmentId}/${child}`);
      assert.include(wake!.text, linkTo(target.threadId));
      assert.include(wake!.text, "requires human action");
    }),
  );

  it.effect("stay quiet about blockers when the watch did not ask for them", () =>
    Effect.gen(function* () {
      const chief = yield* seed("quiet-chief");
      const target = yield* seed("quiet-target");
      const row = yield* watch(chief, target, { notifyOnBlocked: false });
      yield* block(target.threadId, "command");
      yield* evaluate(row);
      assert.lengthOf(yield* wakes(chief.threadId), 0);
    }),
  );

  it.effect("cancel an unread blocker wake once the blocker is gone", () =>
    Effect.gen(function* () {
      const chief = yield* seed("resolved-chief");
      const target = yield* seed("resolved-target");
      yield* watch(chief, target);
      yield* block(target.threadId, "command");
      assert.equal((yield* wakes(chief.threadId))[0]!.run?.status, "queued");
      yield* block(target.threadId, "command", { status: "resolved" });
      assert.equal((yield* wakes(chief.threadId))[0]!.run?.status, "cancelled");

      // The run can end before its request expires; no watch is left to react by then.
      yield* block(target.threadId, "command", { name: "second" });
      yield* finish(target.threadId, "interrupted");
      const [, blocked, settled] = yield* wakes(chief.threadId);
      assert.equal(blocked!.run?.status, "cancelled");
      assert.equal(settled!.run?.status, "queued");
    }),
  );

  it.effect("send one wake for a group after its last member settles", () =>
    Effect.gen(function* () {
      const chief = yield* seedIdle("group-chief");
      const targets = [yield* seed("group-one"), yield* seed("group-two")];
      const rows = yield* Effect.forEach(targets, (target) =>
        watch(chief, target, { wakeGroup: "release" }),
      );
      yield* say(targets[0]!.threadId, "First is ready.");
      yield* finish(targets[0]!.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      assert.equal(yield* stateOf(rows[0]!), "active");

      yield* block(targets[1]!.threadId, "command");
      const [blocked] = yield* wakes(chief.threadId);
      assert.equal(blocked!.source.eventKind, "blocked");
      assert.equal(blocked!.source.wakeGroup, "release");
      yield* finish(chief.threadId);

      yield* finish(targets[1]!.threadId, "failed");
      const settled = (yield* wakes(chief.threadId)).filter(
        (wake) => wake.source.eventKind === "settled",
      );
      assert.lengthOf(settled, 1);
      assert.equal(settled[0]!.source.wakeGroup, "release");
      assert.deepEqual(
        settled[0]!.source.targetThreadIds,
        targets.map((target) => target.threadId),
      );
      for (const target of targets) assert.include(settled[0]!.text, linkTo(target.threadId));
      assert.include(settled[0]!.text, "First is ready.");
      assert.equal(settled[0]!.outcome, "failed");
      assert.isAtMost(Buffer.byteLength(settled[0]!.text), 4096);
      assert.deepEqual(yield* Effect.forEach(rows, stateOf), [
        "settled_delivered",
        "settled_delivered",
      ]);
    }),
  );

  it.effect("keep a large group's wake within the limit", () =>
    Effect.gen(function* () {
      const chief = yield* seedIdle("crowd-chief");
      const targets = yield* Effect.forEach(
        Array.from({ length: 60 }, (_, index) => `crowd-${index}`),
        (name) => seed(name),
      );
      yield* Effect.forEach(targets, (target) => watch(chief, target, { wakeGroup: "crowd" }));
      yield* Effect.forEach(targets, (target) => finish(target.threadId));
      const [wake, ...others] = yield* wakes(chief.threadId);
      assert.lengthOf(others, 0);
      assert.isAtMost(Buffer.byteLength(wake!.text), 4096);
      assert.match(wake!.text, /and \d+ more/);
      assert.lengthOf(wake!.source.targetThreadIds!, 60);
    }),
  );

  it.effect("send no second wake when a crash left a delivered watch active", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const chief = yield* seed("replay-chief");
      const single = yield* seed("replay-single");
      const grouped = yield* seed("replay-grouped");
      const rows = [
        yield* watch(chief, single),
        yield* watch(chief, grouped, { wakeGroup: "replay" }),
      ];
      yield* block(single.threadId, "command");
      yield* finish(single.threadId);
      yield* finish(grouped.threadId);
      yield* endTurns(chief.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 3);
      yield* endTurns(chief.threadId);
      yield* sql`UPDATE orchestration_v2_thread_watches
        SET state = 'active', notified_blocker_ids_json = '[]'
        WHERE watcher_thread_id = ${chief.threadId}`;
      yield* Effect.forEach(rows, evaluate);
      assert.lengthOf(yield* wakes(chief.threadId), 3);
      assert.deepEqual(yield* Effect.forEach(rows, stateOf), [
        "settled_delivered",
        "settled_delivered",
      ]);
    }),
  );

  it.effect("hold a group while its watcher's turn may still add members", () =>
    Effect.gen(function* () {
      const chief = yield* seed("filling-chief");
      const quick = yield* seed("filling-quick");
      const slow = yield* seed("filling-slow");
      const wakeGroup = "filling";
      yield* watch(chief, quick, { wakeGroup });
      yield* finish(quick.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      yield* watch(chief, slow, { wakeGroup });
      yield* finish(slow.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 0);

      yield* finish(chief.threadId);
      const [wake, ...others] = yield* wakes(chief.threadId);
      assert.lengthOf(others, 0);
      assert.deepEqual(wake!.source.targetThreadIds, [quick.threadId, slow.threadId]);
    }),
  );

  it.effect("wake once when several watches name the same thread", () =>
    Effect.gen(function* () {
      const chief = yield* seed("twice-chief");
      const target = yield* seed("twice-target");
      const rows = [
        yield* watch(chief, target, { watchId: "watch:twice:launch" }),
        yield* watch(chief, target, { watchId: "watch:twice:steer" }),
      ];
      yield* block(target.threadId, "user_input");
      yield* Effect.forEach(rows, evaluate);
      assert.deepEqual(kinds(yield* wakes(chief.threadId)), [["blocked", "queued"]]);
      yield* block(target.threadId, "user_input", { status: "resolved" });

      // A second message ran as its own turn, so the one wake has to name both outcomes.
      yield* finishRun(target.threadId, "failed");
      const second = yield* send(target.threadId, "again");
      const later = yield* watch(chief, target, {
        watchId: "watch:twice:again",
        targetRunId: second.id,
      });
      yield* say(target.threadId, "Second answer.");
      yield* finish(target.threadId);
      const settled = (yield* wakes(chief.threadId)).filter(
        ({ source }) => source.eventKind === "settled",
      );
      assert.lengthOf(settled, 1);
      assert.include(settled[0]!.text, `Run ${target.runId}: failed`);
      assert.include(
        settled[0]!.text,
        `Run ${second.id}: completed. Final message: Second answer.`,
      );
      assert.equal(settled[0]!.outcome, "failed");
      assert.deepEqual(yield* Effect.forEach([...rows, later], stateOf), [
        "settled_delivered",
        "settled_delivered",
        "settled_delivered",
      ]);
    }),
  );

  it.effect("drop a gone blocker's wake before the settled wake could start it", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("stale-chief");
      const target = yield* seed("stale-target");
      yield* watch(chief, target);
      yield* block(target.threadId, "command");
      // Leaves the watcher idle with its queue unstarted, so the next dispatch promotes it.
      const active = (yield* orchestrator.getThreadRecords(chief.threadId, ["runs"])).runs[0]!;
      const at = yield* DateTime.now;
      yield* sink.write({
        commandId: CommandId.make("command:runtime-reconcile:stale-chief"),
        events: [
          events.runUpdated({
            id: "event:stale-chief:ended",
            threadId: chief.threadId,
            runId: active.id,
            occurredAt: at,
            payload: { ...active, status: "completed", completedAt: at },
          }),
        ],
      });
      assert.deepEqual(kinds(yield* wakes(chief.threadId)), [["blocked", "queued"]]);
      yield* finish(target.threadId, "interrupted");
      const [blocked, settled] = yield* wakes(chief.threadId);
      assert.equal(blocked!.run?.status, "cancelled");
      assert.isNull(blocked!.run!.startedAt);
      assert.notInclude(["queued", "cancelled"], settled!.run!.status);
    }),
  );

  it.effect("drop a group member's gone blocker while the group still waits", () =>
    Effect.gen(function* () {
      const chief = yield* seed("member-chief");
      const settled = yield* seed("member-settled");
      const working = yield* seed("member-working");
      yield* watch(chief, settled, { wakeGroup: "member" });
      yield* watch(chief, working, { wakeGroup: "member" });
      yield* block(settled.threadId, "command");
      yield* block(working.threadId, "command");
      yield* finish(settled.threadId, "interrupted");
      assert.deepEqual(
        (yield* wakes(chief.threadId))
          .map(({ source, run }) => [source.targetThreadId, run?.status])
          .toSorted(),
        [
          [settled.threadId, "cancelled"],
          [working.threadId, "queued"],
        ],
      );
    }),
  );

  it.effect("drop a blocker's wake when the server missed its answer", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient;
      const chief = yield* seed("missed-chief");
      const target = yield* seed("missed-target");
      const row = yield* watch(chief, target);
      const { event } = yield* block(target.threadId, "command");
      yield* block(target.threadId, "auth_refresh");
      yield* sink.write({
        events: [
          {
            ...event,
            id: EventId.make("event:missed-target:resolved"),
            payload: { ...event.payload, status: "resolved", resolvedAt: yield* DateTime.now },
          },
        ],
      });
      // The crash also came before the wake was recorded on the watch.
      yield* sql`UPDATE orchestration_v2_thread_watches SET notified_blocker_ids_json = '[]'
        WHERE watch_id = ${row.watchId}`;
      yield* evaluate(row);
      assert.deepEqual(
        (yield* wakes(chief.threadId))
          .map(({ source, run }) => [source.requestKind, run?.status])
          .toSorted(),
        [
          ["auth_refresh", "queued"],
          ["command", "cancelled"],
        ],
      );
      assert.equal(yield* stateOf(row), "active");
    }),
  );

  it.effect("report an open question left by a settled thread until it is answered", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const chief = yield* seed("open-chief");
      const target = yield* seed("open-target");
      const { event } = yield* block(target.threadId, "user_input");
      const open = {
        ...event,
        id: EventId.make("event:open-target:message"),
        payload: { ...event.payload, responseCapability: { type: "message" as const } },
      };
      yield* sink.write({ events: [open] });
      yield* finishRun(target.threadId);
      const row = yield* watch(chief, target);
      yield* evaluate(row);
      assert.deepEqual(kinds(yield* wakes(chief.threadId)), [
        ["blocked", "queued"],
        ["settled", "queued"],
      ]);
      assert.equal(yield* stateOf(row), "settled_delivered");

      const answered = {
        ...open,
        id: EventId.make("event:open-target:answered"),
        payload: {
          ...open.payload,
          status: "resolved" as const,
          resolvedAt: yield* DateTime.now,
        },
      };
      yield* sink.write({ events: [answered] });
      yield* handle(answered);
      assert.deepEqual(kinds(yield* wakes(chief.threadId)), [
        ["blocked", "cancelled"],
        ["settled", "queued"],
      ]);
    }),
  );

  it.effect("wait for the watches a watched thread made, then send its own summary", () =>
    Effect.gen(function* () {
      const globalChief = yield* seed("nested-global");
      const repoChief = yield* seed("nested-repo");
      const worker = yield* seed("nested-worker");
      const outer = yield* watch(globalChief, repoChief);
      const inner = yield* watch(repoChief, worker, { createdAt: yield* now });
      yield* say(repoChief.threadId, "Launched one worker.");
      yield* finish(repoChief.threadId);
      assert.lengthOf(yield* wakes(globalChief.threadId), 0);

      yield* finish(worker.threadId);
      assert.equal(yield* stateOf(inner), "settled_delivered");
      assert.lengthOf(yield* wakes(globalChief.threadId), 0);
      yield* say(repoChief.threadId, "The worker is done.");
      yield* finish(repoChief.threadId);
      const [wake, ...others] = yield* wakes(globalChief.threadId);
      assert.lengthOf(others, 0);
      assert.include(wake!.text, "The worker is done.");
      assert.equal(yield* stateOf(outer), "settled_delivered");
    }),
  );

  it.effect("wait for an older watch on a thread the watched run gave more work", () =>
    Effect.gen(function* () {
      const globalChief = yield* seed("forward-global");
      for (const forward of ["watched", "unwatched", "grouped", "none"] as const) {
        const repoChief = yield* seed(`forward-repo-${forward}`);
        const { threadId } = repoChief;
        // A group's wake names its first member, which is not the one the addendum went to.
        const targets = [
          yield* seed(`forward-first-${forward}`),
          yield* seed(`forward-${forward}`),
        ];
        const [first, orchestratorThread] = [targets[0]!, targets[1]!];
        yield* say(threadId, "Launched them.");
        yield* say(orchestratorThread.threadId, "Merged without the addendum.");
        yield* TestClock.adjust("1 second");
        const wakeGroup = forward === "grouped" ? "launches" : null;
        const launches = yield* Effect.forEach(targets, (target) =>
          Effect.flatMap(now, (createdAt) =>
            watch(repoChief, target, {
              watchId: `watch:launch:${target.threadId}`,
              createdAt,
              wakeGroup,
            }),
          ),
        );
        yield* TestClock.adjust("1 second");
        yield* finish(threadId);
        yield* TestClock.adjust("1 minute");

        const addendum = yield* send(threadId, "addendum");
        const outer = yield* watch(globalChief, repoChief, {
          targetRunId: addendum.id,
          createdAt: yield* now,
        });
        yield* say(threadId, "Forwarded it.");
        yield* TestClock.adjust("1 second");
        if (forward !== "none") {
          const queued = yield* sendQueued(repoChief, orchestratorThread.threadId, "addendum");
          if (forward === "watched")
            yield* watch(repoChief, orchestratorThread, {
              watchId: `watch:send:${orchestratorThread.threadId}`,
              targetRunId: queued.id,
              createdAt: yield* now,
            });
        }
        yield* TestClock.adjust("1 second");
        yield* finish(threadId);
        if (forward === "none") {
          // Neither launch is this mission's concern.
          assert.equal(yield* stateOf(outer), "settled_delivered");
          assert.deepEqual(yield* Effect.forEach(launches, stateOf), ["active", "active"]);
          continue;
        }
        assert.equal(yield* stateOf(outer), "active", forward);

        yield* TestClock.adjust("1 minute");
        if (forward !== "watched") {
          // The launch covers the addendum too, so its first answer alone is no news.
          yield* endTurn(orchestratorThread.threadId, orchestratorThread.runId);
          assert.equal(yield* stateOf(launches[1]!), "active", forward);
          assert.lengthOf(yield* wakes(threadId), 0);
          assert.equal(yield* stateOf(outer), "active", forward);
          yield* TestClock.adjust("1 second");
          yield* say(orchestratorThread.threadId, "Merged with the addendum.");
          yield* TestClock.adjust("1 second");
        }
        yield* endTurns(orchestratorThread.threadId);
        if (forward === "grouped") {
          yield* finish(first.threadId);
          assert.equal((yield* wakes(threadId))[0]!.source.targetThreadId, first.threadId);
        } else assert.equal(yield* stateOf(launches[0]!), "active");
        assert.equal(yield* stateOf(launches[1]!), "settled_delivered", forward);
        if (forward !== "watched") {
          const [launched] = yield* wakes(threadId);
          assert.include(launched!.text, "Final message: Merged with the addendum.");
          assert.notInclude(launched!.text, "without the addendum");
        }
        // The older watch's wake carries the mission on, so its answer is the one to report.
        assert.equal(yield* stateOf(outer), "active", forward);
        yield* TestClock.adjust("1 second");
        yield* say(threadId, "The addendum is merged.");
        yield* endTurns(threadId);
        assert.equal(yield* stateOf(outer), "settled_delivered", forward);
        const wake = (yield* wakes(globalChief.threadId)).at(-1)!;
        assert.include(wake.text, "Final message: The addendum is merged.");
      }
      assert.lengthOf(yield* wakes(globalChief.threadId), 4);
    }),
  );

  it.effect("do not take over a watch that settled, or one from an earlier conversation", () =>
    Effect.gen(function* () {
      const globalChief = yield* seed("untaken-global");
      for (const how of ["settled", "fresh", "after fresh"] as const) {
        const repoChief = yield* seed(`untaken-repo-${how}`);
        const worker = yield* seed(`untaken-worker-${how}`);
        const { threadId } = repoChief;
        yield* say(threadId, "Launched it.");
        yield* TestClock.adjust("1 second");
        const launch = yield* watch(repoChief, worker, { createdAt: yield* now });
        yield* TestClock.adjust("1 second");
        yield* finish(threadId);
        yield* TestClock.adjust("1 minute");
        if (how === "after fresh") {
          yield* send(threadId, "start over", { freshContext: true });
          yield* say(threadId, "Started over.");
          yield* TestClock.adjust("1 second");
          yield* finish(threadId);
          yield* TestClock.adjust("1 minute");
        }

        const mission = yield* send(
          threadId,
          "next mission",
          how === "fresh" ? { freshContext: true } : {},
        );
        const outer = yield* watch(globalChief, repoChief, {
          targetRunId: mission.id,
          createdAt: yield* now,
        });
        yield* say(threadId, "Gave it more work.");
        yield* TestClock.adjust("1 second");
        if (how === "settled") {
          yield* finish(worker.threadId);
          assert.equal(yield* stateOf(launch), "settled_delivered");
          assert.deepEqual(kinds(yield* wakes(threadId)), [["settled", "queued"]]);
          yield* TestClock.adjust("1 second");
        }
        yield* sendUnwatched(repoChief, worker.threadId, "more work");
        yield* TestClock.adjust("1 second");
        yield* endTurn(threadId, mission.id);
        assert.equal(yield* stateOf(outer), "settled_delivered", how);
        const wake = (yield* wakes(globalChief.threadId)).at(-1)!;
        assert.include(wake.text, "Final message: Gave it more work.");
      }
      assert.lengthOf(yield* wakes(globalChief.threadId), 3);
    }),
  );

  it.effect("credit every mission behind a joint wake, whichever watch it names", () =>
    Effect.gen(function* () {
      const globalChief = yield* seed("joint-global");
      const repoChief = yield* seed("joint-repo");
      const worker = yield* seed("joint-worker");
      const { threadId } = repoChief;
      const outer = yield* watch(globalChief, repoChief);
      yield* say(threadId, "Launched it.");
      yield* TestClock.adjust("1 second");
      const older = yield* watch(repoChief, worker, {
        watchId: "watch:joint:older",
        createdAt: yield* now,
      });
      yield* TestClock.adjust("1 second");
      yield* finish(threadId);
      yield* TestClock.adjust("1 minute");

      yield* send(threadId, "someone else's request");
      yield* say(threadId, "Asked it something else.");
      yield* TestClock.adjust("1 second");
      const queued = yield* sendQueued(repoChief, worker.threadId, "something else");
      const newer = yield* watch(repoChief, worker, {
        watchId: "watch:joint:newer",
        targetRunId: queued.id,
        createdAt: yield* now,
      });
      yield* TestClock.adjust("1 second");
      yield* finish(threadId);
      assert.equal(yield* stateOf(outer), "active");

      // Both runs end before the reactor looks, and it starts from the newer watch.
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const at = yield* DateTime.now;
      const { runs } = yield* orchestrator.getThreadRecords(worker.threadId, ["runs"]);
      yield* sink.write({
        events: runs.map((run) =>
          events.runUpdated({
            id: `event:${run.id}:ended-unseen`,
            threadId: worker.threadId,
            runId: run.id,
            occurredAt: at,
            payload: {
              ...run,
              status: "completed",
              startedAt: run.startedAt ?? at,
              completedAt: at,
            },
          }),
        ),
      });
      yield* TestClock.adjust("1 second");
      yield* evaluate(newer);
      const [joint, ...others] = yield* wakes(threadId);
      assert.lengthOf(others, 0);
      assert.equal(joint!.source.watchId, newer.watchId);
      assert.isUndefined(joint!.source.wakeGroup);
      assert.equal(yield* stateOf(older), "settled_delivered");
      yield* evaluate(outer);
      assert.equal(yield* stateOf(outer), "active");

      yield* say(threadId, "Both are merged.");
      yield* finish(threadId);
      const [wake] = yield* wakes(globalChief.threadId);
      assert.include(wake!.text, "Final message: Both are merged.");
    }),
  );

  it.effect("let the watcher's latest open watch report what it sends unwatched", () =>
    Effect.gen(function* () {
      const chief = yield* seed("latest-chief");
      for (const how of ["fresh", "watched", "after watched"] as const) {
        const target = yield* seed(`latest-${how}`);
        const { threadId } = target;
        const row = yield* watch(chief, target);
        yield* say(threadId, "First answer.");
        yield* TestClock.adjust("1 second");
        const second = yield* sendQueued(
          chief,
          threadId,
          "second",
          how === "fresh" ? { freshContext: true } : {},
        );
        const later =
          how === "fresh"
            ? undefined
            : yield* watch(chief, target, { watchId: `watch:${how}`, targetRunId: second.id });
        if (how === "after watched") yield* sendQueued(chief, threadId, "third");
        yield* TestClock.adjust("1 second");

        // None of these is the first watch's to report.
        yield* endTurn(threadId, target.runId);
        assert.equal(yield* stateOf(row), "settled_delivered", how);
        assert.include((yield* wakes(chief.threadId)).at(-1)!.text, "Final message: First answer.");
        if (later === undefined) continue;
        yield* TestClock.adjust("1 second");
        if (how === "after watched") {
          yield* endTurn(threadId, second.id);
          assert.equal(yield* stateOf(later), "active");
          yield* TestClock.adjust("1 second");
        }
        yield* say(threadId, "Last answer.");
        yield* finish(threadId);
        assert.equal(yield* stateOf(later), "settled_delivered");
        assert.include((yield* wakes(chief.threadId)).at(-1)!.text, "Final message: Last answer.");
      }
    }),
  );

  it.effect("report an unwatched addendum's answer over a result submitted before it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("stale-output-chief");
      for (const submitted of ["before", "during"] as const) {
        const target = yield* seed(`stale-output-${submitted}`);
        const { threadId } = target;
        yield* finishRun(threadId);
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`command:${threadId}:ask`),
            messageId: MessageId.make(`message:${threadId}:ask`),
            threadId,
            text: "Return a verdict",
            outputSchema: { type: "object" },
          }),
        );
        const asked = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
        const row = yield* watch(chief, target, { targetRunId: asked.id });
        const submit = orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:${threadId}:submit`),
          threadId,
          runId: asked.id,
          value: { verdict: "ship" },
        });
        if (submitted === "before") yield* submit;
        const addendum = yield* sendQueued(chief, threadId, "addendum");
        yield* TestClock.adjust("1 second");
        yield* endTurn(threadId, asked.id);
        assert.equal(yield* stateOf(row), "active");
        yield* TestClock.adjust("1 second");
        yield* say(threadId, "The addendum changes nothing.");
        yield* TestClock.adjust("1 second");
        if (submitted === "during") yield* submit;
        yield* endTurn(threadId, addendum.id);
        const wake = (yield* wakes(chief.threadId)).at(-1)!;
        assert.include(
          wake.text,
          submitted === "before"
            ? "Final message: The addendum changes nothing."
            : 'Structured output: {"verdict":"ship"}',
        );
      }
    }),
  );

  it.effect("settle at once when a finished thread's last watch is cancelled", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const globalChief = yield* seed("cancelled-global");
      const repoChief = yield* seed("cancelled-repo");
      const worker = yield* seed("cancelled-worker");
      yield* watch(globalChief, repoChief);
      const inner = yield* watch(repoChief, worker);
      yield* finish(repoChief.threadId);
      assert.lengthOf(yield* wakes(globalChief.threadId), 0);

      const { thread } = yield* orchestrator.getThreadRecords(repoChief.threadId, []);
      const archivedAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:cancelled-repo:archive"),
            type: "thread.metadata-updated",
            threadId: repoChief.threadId,
            occurredAt: archivedAt,
            payload: { ...thread, archivedAt },
          },
        ],
      });
      yield* evaluate(inner);
      assert.equal(yield* stateOf(inner), "cancelled");
      assert.lengthOf(yield* wakes(globalChief.threadId), 1);
    }),
  );

  it.effect("let threads that watch each other settle, directly or through a third", () =>
    Effect.gen(function* () {
      const [first, second, third] = [
        yield* seed("cycle-first"),
        yield* seed("cycle-second"),
        yield* seed("cycle-third"),
      ];
      const rows = [
        yield* watch(first, second),
        yield* watch(second, third),
        yield* watch(third, first),
        yield* watch(second, first),
      ];
      yield* finish(first.threadId);
      yield* finish(second.threadId);
      yield* finish(third.threadId);
      for (const { threadId } of [first, second, third, first, second, third]) {
        yield* endTurns(threadId);
      }
      assert.deepEqual(
        yield* Effect.forEach(rows, stateOf),
        rows.map(() => "settled_delivered" as const),
      );
    }),
  );

  it.effect("report the watched run, not a later one the thread ran for someone else", () =>
    Effect.gen(function* () {
      const chief = yield* seed("mission-chief");
      const target = yield* seed("mission-target");
      yield* watch(chief, target);
      yield* say(target.threadId, "Half done.");
      yield* finishRun(target.threadId, "failed");
      yield* send(target.threadId, "unrelated");
      yield* say(target.threadId, "Unrelated answer.");
      yield* finish(target.threadId);
      const [wake] = yield* wakes(chief.threadId);
      assert.equal(wake!.outcome, "failed");
      assert.include(wake!.text, "status failed");
      assert.notInclude(wake!.text, "Unrelated answer.");
    }),
  );

  it.effect("report a mission's last wake, not a fresh conversation that follows it", () =>
    Effect.gen(function* () {
      const chief = yield* seed("wake-chief");
      const target = yield* seed("wake-target");
      yield* watch(chief, target);
      const child = yield* delegate(target, "subtask");
      yield* say(target.threadId, "Delegated it.");
      yield* finishRun(target.threadId);
      yield* finishRun(child);
      yield* deliverTo(target);
      yield* say(target.threadId, "The subtask is merged.");
      yield* finishRun(target.threadId);
      yield* send(target.threadId, "unrelated", { freshContext: true });
      yield* say(target.threadId, "Unrelated answer.");
      yield* finish(target.threadId);
      const [wake] = yield* wakes(chief.threadId);
      assert.include(wake!.text, "Final message: The subtask is merged.");
    }),
  );

  it.effect("never fall back to an earlier conversation when the watched run said nothing", () =>
    Effect.gen(function* () {
      const chief = yield* seed("silent-chief");
      for (const options of [{ freshContext: true }, {}] as const) {
        const target = yield* seed(`silent-target-${"freshContext" in options}`);
        yield* say(target.threadId, "An earlier answer.");
        yield* finishRun(target.threadId);
        const run = yield* send(target.threadId, "new task", options);
        yield* watch(chief, target, { targetRunId: run.id });
        yield* say(target.threadId, " ");
        yield* finish(target.threadId);
        const wake = (yield* wakes(chief.threadId)).at(-1)!;
        assert.include(wake.text, "status completed");
        assert.notInclude(wake.text, "An earlier answer.");
        assert.notInclude(wake.text, "Final message");
      }
    }),
  );

  it.effect("wait out a restart continuation whose start retry is not scheduled yet", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const chief = yield* seed("retry-chief");
      const target = yield* seed("retry-target");
      yield* finishRun(target.threadId, "cancelled");
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:retry-target:continue"),
          messageId: MessageId.make("message:retry-target:continue"),
          threadId: target.threadId,
          text: "Continue",
          createdBy: "agent",
          creationSource: "server",
          restartContinuationOfRunId: target.runId,
        }),
      );
      const row = yield* watch(chief, target);
      const continuation = (yield* orchestrator.getThreadRecords(target.threadId, [
        "runs",
      ])).runs.at(-1)!;
      const at = yield* DateTime.now;
      const failed = events.runUpdated({
        id: "event:retry-target:failed",
        threadId: target.threadId,
        runId: continuation.id,
        occurredAt: at,
        payload: { ...continuation, status: "failed", startedAt: at, completedAt: at },
      });
      // Holding the thread's lock keeps the reaction that schedules the retry from running first.
      yield* executor.withLock(
        target.threadId,
        Effect.gen(function* () {
          yield* sink.write({ events: [failed] });
          yield* handle(failed);
          assert.equal(yield* stateOf(row), "active");
          yield* outbox.enqueue([
            {
              id: `effect:restart-continuation:${continuation.id}`,
              commandId: CommandId.make("command:retry-target:retry"),
              threadId: target.threadId,
              request: { type: "provider-runtime.continue", sourceRunId: continuation.id },
            },
          ]);
          const cancelled = yield* outbox.cancelUnsettled({
            threadId: target.threadId,
            effectTypes: ["provider-runtime.continue"],
            reason: "declined",
          });
          yield* outbox.signalCancellations(cancelled);
        }),
      );
      yield* TestClock.adjust("1 minute");
      yield* awaitWake(chief.threadId);
      assert.include((yield* wakes(chief.threadId))[0]!.text, "status failed");
    }),
  );

  it.effect("wake a watcher above the calling agent's own modes", () =>
    Effect.gen(function* () {
      const chief = yield* seed("limit-chief");
      const target = yield* seed("limit-target");
      const row = yield* watch(chief, target);
      yield* finishRun(target.threadId);
      yield* evaluate(row).pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "approval-required",
          interactionMode: "plan",
        }),
      );
      assert.equal(yield* stateOf(row), "settled_delivered");
    }),
  );

  it.effect("cancel with a deleted or archived watcher", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const target = yield* seed("gone-target");
      const deleted = yield* seed("gone-deleted");
      const archived = yield* seed("gone-archived");
      const rows = [yield* watch(deleted, target), yield* watch(archived, target)];
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:gone-deleted:delete"),
        threadId: deleted.threadId,
      });
      yield* handle(storedEvents.find(({ event }) => event.type === "thread.deleted")!.event);
      assert.equal(yield* stateOf(rows[0]!), "cancelled");

      const { thread } = yield* orchestrator.getThreadRecords(archived.threadId, []);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:gone-archived:archive"),
            type: "thread.metadata-updated",
            threadId: archived.threadId,
            occurredAt: now,
            payload: { ...thread, archivedAt: now },
          },
        ],
      });
      yield* finish(target.threadId);
      assert.equal(yield* stateOf(rows[1]!), "cancelled");
      assert.lengthOf(yield* wakes(archived.threadId), 0);
    }),
  );

  it.effect("tell a live watcher that its target was deleted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("deleted-chief");
      const target = yield* seed("deleted-target");
      const row = yield* watch(chief, target);
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:deleted-target:delete"),
        threadId: target.threadId,
      });
      yield* handle(storedEvents.find(({ event }) => event.type === "thread.deleted")!.event);
      const [wake] = yield* wakes(chief.threadId);
      assert.include(wake!.text, "Target thread was deleted.");
      assert.equal(wake!.outcome, "cancelled");
      assert.equal(yield* stateOf(row), "settled_delivered");
    }),
  );

  it.effect("outlive the watcher's fresh context", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = yield* seed("clear-chief");
      const target = yield* seed("clear-target");
      const row = yield* watch(chief, target);
      yield* finish(chief.threadId);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:clear-chief:fresh"),
          messageId: MessageId.make("message:clear-chief:fresh"),
          threadId: chief.threadId,
          text: "Start over",
          freshContext: true,
        }),
      );
      yield* handle(yield* latestRunEvent(chief.threadId));
      assert.equal(yield* stateOf(row), "active");
      yield* finish(target.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 1);
    }),
  );

  it.effect("recover watches settled while the server was down, then follow live events", () =>
    Effect.gen(function* () {
      const reactor = yield* ThreadWatchReactor.ThreadWatchReactor;
      const settledChief = yield* seed("recover-settled-chief");
      const settled = yield* seed("recover-settled");
      yield* watch(settledChief, settled);
      yield* finishRun(settled.threadId);
      const liveChief = yield* seed("recover-live-chief");
      const live = yield* seed("recover-live");
      yield* watch(liveChief, live);

      yield* reactor.start();
      yield* awaitWake(settledChief.threadId);
      yield* finishRun(live.threadId);
      yield* awaitWake(liveChief.threadId);
      assert.lengthOf(yield* wakes(settledChief.threadId), 1);
      assert.lengthOf(yield* wakes(liveChief.threadId), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("follow events again after the event stream fails", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const failed = yield* Deferred.make<void>();
      let streams = 0;
      const layerFlaky = Layer.succeed(EventSink.EventSinkV2, {
        ...sink,
        stream: (input: Parameters<typeof sink.stream>[0]) =>
          input?.reactor !== "lifecycle" || streams++ > 0
            ? sink.stream(input)
            : Stream.fromEffectDrain(Deferred.succeed(failed, undefined)).pipe(
                Stream.concat(Stream.die("the stream broke")),
              ),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor;
        const chief = yield* seed("flaky-chief");
        const target = yield* seed("flaky-target");
        yield* watch(chief, target);
        yield* reactor.start();
        yield* Deferred.await(failed);
        yield* finishRun(target.threadId);
        yield* TestClock.adjust("1 second");
        yield* awaitWake(chief.threadId);
        assert.lengthOf(yield* wakes(chief.threadId), 1);
      }).pipe(
        Effect.provide(
          Layer.fresh(ThreadWatchReactor.layer).pipe(
            Layer.provide(layerFlaky),
            Layer.provide(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(environmentId),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );
});

it.effect("follow a watched queued message into the run it is steered into", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("watch-promotion");
    const layerPromotion = ThreadWatchReactor.layer.pipe(
      Layer.provideMerge(ThreadWatchStore.layer),
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provideMerge(Layer.merge(layer, database)),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const activeRunId = started[0]!.runId;
      const chief = yield* seed("promotion-chief");
      const blocker = yield* block(threadId, "command");
      const queued = yield* sendQueued(chief, threadId, "queued");
      const row = yield* watch(chief, {
        threadId,
        runId: queued.id,
        rootNodeId: queued.rootNodeId!,
      });
      yield* evaluate(row);
      assert.lengthOf(yield* wakes(chief.threadId), 0);

      const { storedEvents } = yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("command:promote"),
        threadId,
        queuedRunId: queued.id,
        targetRunId: activeRunId,
      });
      yield* worker.drain();
      assert.isTrue(steered[0]?.endsWith("queued"));
      const { runs, messages } = yield* orchestrator.getThreadRecords(threadId, [
        "runs",
        "messages",
      ]);
      assert.equal(runs.find((run) => run.id === queued.id)?.status, "cancelled");
      assert.equal(
        messages.find((message) => message.id === queued.userMessageId)?.runId,
        activeRunId,
      );
      for (const { event } of storedEvents) yield* handle(event);
      // The message now waits behind the run's open blocker, so its watcher hears of that.
      const [blocked, ...early] = yield* wakes(chief.threadId);
      assert.lengthOf(early, 0);
      assert.equal(blocked!.source.requestId, blocker.requestId);
      assert.equal(yield* stateOf(row), "active");

      yield* endTurns(threadId);
      const settled = (yield* wakes(chief.threadId)).filter(
        ({ source }) => source.eventKind === "settled",
      );
      assert.lengthOf(settled, 1);
      assert.equal(settled[0]!.outcome, "completed");
      assert.include(settled[0]!.text, "status completed");
      assert.equal(yield* stateOf(row), "settled_delivered");
    }).pipe(Effect.provide(layerPromotion));
  }),
);
