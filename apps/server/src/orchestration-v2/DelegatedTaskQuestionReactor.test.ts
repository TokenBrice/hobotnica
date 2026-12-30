import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  RuntimeRequestId,
  type OrchestrationV2Subagent,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { commands, events } from "./testkit/OrchestrationBuilders.ts";
import {
  finish,
  layerTest as layerWave,
  lifecycleOracle,
  modelSelection,
  seed,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

const layerTest = DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerWave));

const delegate = Effect.fnUntraced(function* (
  parent: Effect.Success<ReturnType<typeof seed>>,
  task: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`delegate:${task}`),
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
  return subagents.find((candidate) => candidate.prompt === task)!;
});

/** Records a pending live question from the child's latest run and hands it to the reactor. */
const ask = Effect.fnUntraced(function* (task: OrchestrationV2Subagent) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
  const threadId = task.childThreadId!;
  const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  const now = yield* DateTime.now;
  const question = events.runtimeRequestUpdated({
    id: `event:question:${run.id}`,
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: RuntimeRequestId.make(`request:question:${run.id}`),
      nodeId: run.rootNodeId!,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("session:question"),
      },
      createdAt: now,
      resolvedAt: null,
    },
  });
  yield* sink.write({ events: [question] });
  yield* reactor.handle(question);
});

const questionWakes = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    Effect.map(
      orchestrator.getThreadRecords(threadId, ["messages"]),
      ({ messages }) =>
        messages.filter((message) => message.notification?.summary.endsWith("has a question"))
          .length,
    ),
  );

it.layer(layerTest)("delegated task questions", (it) => {
  it.effect("wake the parent for the task's own run, not for another thread's later message", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("question-owner");
      const task = yield* delegate(parent, "own question");
      yield* ask(task);
      assert.equal(yield* questionWakes(parent.threadId), 1);

      // The task stays active on its own delegate after its run ends.
      const child = task.childThreadId!;
      const [run] = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs;
      yield* delegate(
        { threadId: child, runId: run!.id, rootNodeId: run!.rootNodeId! },
        "nested work",
      );
      yield* finish(child);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:question-owner:direct"),
          messageId: MessageId.make("message:question-owner:direct"),
          threadId: task.childThreadId!,
          text: "Another thread asks directly",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:question-owner:unrelated"),
        }),
      );
      yield* ask(task);
      assert.equal(yield* questionWakes(parent.threadId), 1);
    }),
  );

  it.effect("do not wake a parent whose Stop disposed the task", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("question-disposed");
      const task = yield* delegate(parent, "disposed question");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:question-disposed:stop"),
        threadId: parent.threadId,
      });
      yield* ask(task);
      assert.equal(yield* questionWakes(parent.threadId), 0);
    }),
  );
});
