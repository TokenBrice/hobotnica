import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  ProviderSessionId,
  RuntimeRequestId,
  type RuntimeRequestKind,
  type ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { SqlClient } from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  commands,
  events,
  messageFixture,
  providerThreadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import * as ThreadWatchReactor from "./ThreadWatchReactor.ts";
import * as ThreadWatchStore from "./ThreadWatchStore.ts";
import {
  deliver,
  finish as finishRun,
  layerTest as layerWave,
  lifecycleOracle,
  modelSelection,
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

const linkPullRequest = Effect.fnUntraced(function* (threadId: ThreadId, number: number) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const key = { host: "github.com", repository: "owner/repo", number };
  const url = `https://github.com/owner/repo/pull/${number}`;
  yield* orchestrator.dispatch({
    type: "thread.pull-request.link",
    commandId: CommandId.make(`link:${threadId}:${number}`),
    threadId,
    ...key,
    url,
    source: "agent",
  });
  yield* orchestrator.dispatch({
    type: "thread.pull-request.watch",
    commandId: CommandId.make(`watch-pr:${threadId}:${number}`),
    threadId,
    ...key,
    watching: true,
  });
  return url;
});

it.layer(layerTest)("thread watches", (it) => {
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
      assert.include(wake!.text, "hobotnica_thread_read");
      assert.isAtMost(Buffer.byteLength(wake!.text), 4096);
    }),
  );

  it.effect("do not wait for the target's pull request watch, and name the pull request", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const chief = yield* seed("pr-chief");
      const target = yield* seed("pr-target");
      yield* watch(chief, target);
      const url = yield* linkPullRequest(target.threadId, 7);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const shell = yield* orchestrator.getThreadShell(target.threadId);
      assert.isDefined(shell?.pullRequests?.[0]?.watch);
      const now = yield* DateTime.now;
      const { providerThreads } = yield* orchestrator.getThreadRecords(target.threadId, [
        "providerThreads",
      ]);
      yield* sink.write({
        events: [
          events.providerThreadUpdated({
            id: "event:pr-target:tasks",
            threadId: target.threadId,
            occurredAt: now,
            payload: providerThreadFixture({
              ...providerThreads[0]!,
              pendingBackgroundTasks: [
                { taskId: "pull-request-watch:github.com/owner/repo#7", kind: "monitor" },
              ],
            }),
          }),
        ],
      });
      yield* finish(target.threadId);
      const [wake] = yield* wakes(chief.threadId);
      assert.include(wake!.text, url);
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
      const chief = yield* seed("group-chief");
      const targets = [yield* seed("group-one"), yield* seed("group-two")];
      const rows = yield* Effect.forEach(targets, (target) =>
        watch(chief, target, { wakeGroup: "release" }),
      );
      yield* say(targets[0]!.threadId, "First is ready.");
      yield* finish(targets[0]!.threadId);
      assert.lengthOf(yield* wakes(chief.threadId), 0);
      assert.equal(yield* stateOf(rows[0]!), "active");

      yield* block(targets[1]!.threadId, "command");
      assert.equal((yield* wakes(chief.threadId))[0]!.source.eventKind, "blocked");

      yield* finish(targets[1]!.threadId, "failed");
      const settled = (yield* wakes(chief.threadId)).filter(
        (wake) => wake.source.eventKind === "settled",
      );
      assert.lengthOf(settled, 1);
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
      const chief = yield* seed("crowd-chief");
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
      assert.lengthOf(yield* wakes(chief.threadId), 3);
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
});
