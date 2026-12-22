import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  EventId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import {
  orchestrationCommandDuration,
  orchestrationCommandsTotal,
} from "../observability/Metrics.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
} from "./orchestrator/errors.ts";
import { providerTurnForRun } from "./orchestrator/helpers.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreReadError } from "./projection/errors.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  commands,
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  runFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import { makeStubAdapter } from "../testUtils/layers.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = makeStubAdapter("No provider process needed for metadata controls");
const layerTest = ProviderReplayHarness.replayHarnessLayer("control-reads", [adapter]);

it.effect.each(
  (["provider.switch", "thread.model-selection.set"] as const).flatMap((type) =>
    [
      { active: true, selectionChange: "instance" },
      { active: false, selectionChange: "instance" },
      { active: true, selectionChange: "next-turn" },
      { active: true, selectionChange: "restart" },
    ].map((scenario) => ({ type, ...scenario })),
  ),
)("$type $selectionChange ($active)", ({ type, active, selectionChange }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:instance-switch");
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make("session:instance-switch");
    const providerThreadId = ProviderThreadId.make("provider-thread:instance-switch");
    const runId = RunId.make("run:instance-switch");
    const nodeId = NodeId.make("node:instance-switch");
    const attemptId = RunAttemptId.make("attempt:instance-switch");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-instance-switch"),
        threadId,
        projectId: ProjectId.make("project:instance-switch"),
        title: "Instance switch",
        modelSelection,
      }),
    );
    yield* projections.apply({
      id: EventId.make("instance-switch:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("instance-switch:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThreadFixture({
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        nativeThreadRef: {
          driver: adapter.driver,
          nativeId: "native:instance-switch",
          strength: "strong",
        },
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        createdAt: now,
      }),
    });
    if (active) {
      yield* projections.apply({
        id: EventId.make("instance-switch:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:instance-switch"),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
        }),
      });
      yield* projections.apply({
        id: EventId.make("instance-switch:turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:instance-switch"),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: adapter.driver, nativeId: "native:turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }
    const before = yield* projections.getThreadProjection(threadId);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const commandId = CommandId.make("switch-instance");
    const target = {
      instanceId:
        selectionChange === "instance" ? ProviderInstanceId.make("codex-other") : instanceId,
      model: selectionChange === "instance" ? modelSelection.model : "gpt-6",
    };
    const outcome = yield* orchestrator
      .dispatch({
        type,
        commandId,
        threadId,
        modelSelection: target,
      })
      .pipe(Effect.result);
    const after = yield* projections.getThreadProjection(threadId);
    if (active && selectionChange !== "next-turn") {
      assert.deepEqual(
        after,
        before,
        "a refused switch must preserve the turn, session and selection",
      );
      assert.deepEqual(
        yield* outbox.listByCommandId(commandId),
        [],
        "a refused switch must not release the provider session",
      );
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      assert.ok(Result.isFailure(outcome));
      assert.instanceOf(outcome.failure, OrchestratorProviderSelectionBusyError);
    } else {
      assert.ok(Result.isSuccess(outcome));
      assert.deepEqual(after.thread.modelSelection, target);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.providerTurns, before.providerTurns);
    }
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.replayHarnessLayer("instance-switch", [
        {
          ...adapter,
          planSelectionTransition: () =>
            Effect.succeed(
              selectionChange === "restart"
                ? { type: "restart_session" as const }
                : { type: "apply_on_next_turn" as const },
            ),
        },
        { ...adapter, instanceId: ProviderInstanceId.make("codex-other") },
      ]),
    ),
  ),
);

it.effect(
  "records approval feedback and targets only its runtime request without dispatching a parent turn",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:approval-feedback");
      const sessionId = ProviderSessionId.make("session:approval-feedback");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create-approval-feedback"),
          threadId,
          projectId: ProjectId.make("project:approval-feedback"),
          title: "Parent",
          modelSelection,
        }),
      );
      yield* projections.apply({
        id: EventId.make("session:approval-feedback"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const name of ["child", "other"]) {
        yield* projections.apply({
          id: EventId.make(`request:${name}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(name),
            nodeId: NodeId.make(`node:${name}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: sessionId,
              supportsFeedback: name === "child",
            },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      const commandId = CommandId.make("respond:approval-feedback");
      const feedback = "Run it in a safer manner.";
      for (const [index, invalid] of [
        { requestId: RuntimeRequestId.make("other"), decision: "decline" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "accept" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "decline" as const, feedback: "  " },
      ].entries()) {
        const rejectedId = CommandId.make(`invalid-feedback:${index}`);
        const rejected = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: rejectedId,
            threadId,
            ...invalid,
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(rejected));
        assert.deepEqual(yield* outbox.listByCommandId(rejectedId), []);
      }
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId: RuntimeRequestId.make("child"),
        decision: "decline",
        feedback,
      });
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "child")?.feedback,
        feedback,
      );
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "other")?.status,
        "pending",
      );
      assert.equal(projection.messages.at(-1)?.text, feedback);
      const feedbackMessageId = MessageId.make("approval-feedback:child");
      assert.ok(
        projection.visibleTurnItems.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      const history = yield* projections.getTimelinePage(threadId, { limit: 20, view: "messages" });
      assert.ok(
        history.items.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      assert.equal(projection.runs.length, 0);
      assert.deepEqual(
        (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request),
        [
          {
            type: "runtime-request.respond",
            providerSessionId: sessionId,
            requestId: RuntimeRequestId.make("child"),
            decision: "decline",
            feedback,
          },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects malformed user_input answers with an invalid reason and guidance", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:invalid-user-input-answers");
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make("session:invalid-user-input-answers");
    const requestId = RuntimeRequestId.make("request:invalid-user-input-answers");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create:invalid-user-input-answers"),
        threadId,
        projectId: ProjectId.make("project:invalid-user-input-answers"),
        title: "Invalid answers",
        modelSelection,
      }),
    );
    yield* projections.apply({
      id: EventId.make("invalid-user-input:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("invalid-user-input:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId: NodeId.make("node:invalid-user-input"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: sessionId },
        createdAt: now,
        resolvedAt: null,
      },
    });

    const rejected = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:invalid-user-input-answers"),
        threadId,
        requestId,
        answers: { q1: { answer: "Option A" } },
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(rejected));
    if (Result.isFailure(rejected)) {
      assert.equal(rejected.failure._tag, "OrchestratorDispatchError");
      if (rejected.failure._tag === "OrchestratorDispatchError") {
        assert.equal(rejected.failure.reason, "invalid");
        assert.equal(typeof rejected.failure.cause, "string");
        assert.include(String(rejected.failure.cause), "Invalid answers");
      }
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("marks a never-visited thread's first completion unread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:completion-watermark");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-completion-watermark"),
        threadId,
        projectId: ProjectId.make("project:completion-watermark"),
        title: "Background task",
        modelSelection,
      }),
    );
    assert.isNull((yield* projections.getThreadShell(threadId))?.lastVisitedAt);
    const dispatch = (id: string) =>
      orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: "Run in the background",
          dispatchMode: { type: "defer_start" },
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );
    yield* TestClock.adjust("1 second");
    const dispatchedAt = yield* DateTime.now;
    yield* dispatch("first-completion-watermark");
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt-completion-watermark"),
      threadId,
      runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
    });
    // The run ends in the dispatch's millisecond and must still be unread.
    const ended = yield* projections.getThreadShell(threadId);
    assert.ok(ended?.lastVisitedAt && ended.latestRunCompletedAt);
    assert.equal(
      DateTime.toEpochMillis(ended.lastVisitedAt),
      DateTime.toEpochMillis(dispatchedAt) - 1,
    );
    assert.isAbove(
      DateTime.toEpochMillis(ended.latestRunCompletedAt),
      DateTime.toEpochMillis(ended.lastVisitedAt),
    );

    yield* TestClock.adjust("1 second");
    yield* dispatch("second-completion-watermark");
    assert.deepEqual(
      (yield* projections.getThreadShell(threadId))?.lastVisitedAt,
      ended.lastVisitedAt,
    );
  }).pipe(Effect.provide(layerTest)),
);

const completeThread = Effect.fn("test.completeThread")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch(
    commands.threadCreate({
      commandId: CommandId.make(`create-${name}`),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Completed in the background",
      modelSelection,
    }),
  );
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`dispatch-${name}`),
      threadId,
      messageId: MessageId.make(`dispatch-${name}`),
      text: "Run in the background",
      dispatchMode: { type: "defer_start" },
      createdBy: "agent",
      creationSource: "mcp",
    }),
  );
  yield* orchestrator.dispatch({
    type: "run.interrupt",
    commandId: CommandId.make(`interrupt-${name}`),
    threadId,
    runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
  });
  const completedAt = (yield* projections.getThreadProjection(threadId)).runs.at(-1)?.completedAt;
  assert.ok(completedAt);
  return { threadId, completedAt };
});

it.effect("mark unread rewinds the visit to just before the latest completion", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, completedAt } = yield* completeThread("mark-unread-completed");
    yield* TestClock.adjust("1 minute");
    yield* orchestrator.dispatch({
      type: "thread.visit",
      commandId: CommandId.make("visit-completed"),
      threadId,
      visitedAt: DateTime.formatIso(yield* DateTime.now),
    });
    const visited = yield* projections.getThread(threadId);

    yield* orchestrator.dispatch({
      type: "thread.mark-unread",
      commandId: CommandId.make("mark-unread-completed"),
      threadId,
    });
    assert.deepEqual(yield* projections.getThread(threadId), {
      ...visited,
      lastVisitedAt: DateTime.subtract(completedAt, { milliseconds: 1 }),
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "dispatches metadata, queue resume and request controls without hydrating unrelated history",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:control-dispatch");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create-control"),
          threadId,
          projectId: ProjectId.make("project:control-dispatch"),
          title: "Before",
          modelSelection,
        }),
      );
      for (const enabled of [false, true]) {
        yield* orchestrator.dispatch({
          type: "thread.auto-settle.set",
          commandId: CommandId.make(`auto-settle-${enabled}`),
          threadId,
          enabled,
        });
        const updated = yield* projections.getThreadProjection(threadId);
        assert.equal(updated.thread.autoSettleDisabledAt == null, enabled);
        const shell = yield* projections.getThreadShell(threadId);
        assert.ok(shell);
        assert.equal(shell.autoSettleDisabledAt == null, enabled);
      }
      yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete', ${threadId}, NULL, NULL, 'assistant', 0, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      assert.equal((yield* Effect.exit(projections.getThreadProjection(threadId)))._tag, "Failure");
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-empty-queue"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename-control"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("mode-control"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("model-control"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
      const sessionId = ProviderSessionId.make("session:control-dispatch");
      yield* projections.apply({
        id: EventId.make("attach-control"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-6",
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const mode of ["live", "message"] as const) {
        const requestId = RuntimeRequestId.make(`request:${mode}`);
        yield* projections.apply({
          id: EventId.make(`request:${mode}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: NodeId.make(`node:${mode}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability:
              mode === "live"
                ? { type: "live", providerSessionId: sessionId }
                : { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
        const nodeId = NodeId.make(`node:${mode}`);
        yield* projections.apply({
          id: EventId.make(`node:${mode}`),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`item:${mode}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make(`item:${mode}`),
            threadId,
            runId: null,
            nodeId,
            ordinal: mode === "live" ? 1 : 2,
            status: "waiting",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId,
            questions: ["text", "list", "codex"].map((id) => ({
              id,
              header: id,
              question: "Which color?",
              options: [],
            })),
          }),
        });
        const answers = { text: "Blue", list: ["Red"], codex: { answers: ["Green"] } };
        const normalizedAnswers = { ...answers, codex: ["Green"] };
        if (mode === "live") {
          const pending = yield* projections.getRuntimeResponseContext(threadId, requestId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          for (const [index, value] of [
            null,
            42,
            { choice: "Blue" },
            ["Blue", 42],
            { answers: [42] },
          ].entries()) {
            const commandId = CommandId.make(`invalid-answer:${index}`);
            const result = yield* orchestrator
              .dispatch({
                type: "runtime-request.respond",
                commandId,
                threadId,
                requestId,
                answers: { ...answers, invalid: value },
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(result));
            assert.deepEqual(
              yield* projections.getRuntimeResponseContext(threadId, requestId),
              pending,
            );
            assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
            assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          }
        }
        yield* orchestrator.dispatch(
          mode === "live"
            ? {
                type: "runtime-request.respond",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
                answers,
              }
            : {
                type: "thread.user-input.dismiss",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
              },
        );
        assert.equal(
          (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
          "resolved",
        );
        const response = yield* projections.getRuntimeResponseContext(threadId, requestId);
        assert.equal(response.node?.status, mode === "live" ? "completed" : "cancelled");
        assert.equal(response.item?.status, mode === "live" ? "completed" : "cancelled");
        if (mode === "live") {
          assert.deepEqual(response.request?.answers, normalizedAnswers);
          assert.equal(response.item?.type, "user_input_request");
          if (response.item?.type === "user_input_request") {
            assert.deepEqual(response.item.questionAnswer?.answers, normalizedAnswers);
          }
          const effects = yield* outbox.listByCommandId(CommandId.make(`respond:${mode}`));
          assert.deepEqual(
            effects.map((effect) => effect.request),
            [
              {
                type: "runtime-request.respond",
                providerSessionId: sessionId,
                requestId,
                answers: normalizedAnswers,
              },
            ],
          );
        }
      }
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("workspace-control"),
        threadId,
        worktreePath: "/new-repo",
      });
      const thread = yield* projections.getThread(threadId);
      assert.equal(thread.title, "After");
      assert.equal(thread.modelSelection.model, "gpt-6");
      assert.equal(thread.runtimeMode, "approval-required");
      assert.deepEqual(
        (yield* projections.getThreadProviderContext(threadId)).providerSessions,
        [],
      );
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          type, status, ordinal, updated_at, payload_json)
        VALUES ('obsolete-output', ${threadId}, NULL, NULL, NULL, NULL,
          'command_execution', 'completed', 900, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
        VALUES ('obsolete-plan', ${threadId}, NULL, 'old-node', 'proposed', 'completed', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_handoffs
        (context_handoff_id, thread_id, target_run_id, strategy, status, updated_at, payload_json)
        VALUES ('obsolete-handoff', ${threadId}, 'old-run', 'full_thread_summary', 'ready', ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      for (const status of [
        "resolved_native",
        "resolved_portable",
        "failed",
        "consumed",
        "superseded",
      ]) {
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
          (context_transfer_id, source_thread_id, target_thread_id, target_run_id,
            type, status, updated_at, payload_json)
          VALUES (${`obsolete-transfer:${status}`}, 'old-source', ${threadId}, NULL,
            'merge_back', ${status}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      }
      assert.equal(
        (yield* Effect.exit(projections.getThreadRecords(threadId, ["contextTransfers"])))._tag,
        "Failure",
      );
      // A delegated task that ended and handed its result over.
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
          child_thread_id, origin, status, updated_at, payload_json, completion_delivery_state)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'codex', 'obsolete-task-thread',
          'old-child', 'app_owned', 'completed', ${DateTime.formatIso(now)}, '{"obsolete":true}',
          'delivered')`;
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'subagent', 'completed',
          '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('obsolete-task-thread', 'old-child', 'codex', 'idle', ${DateTime.formatIso(now)},
          '{"obsolete":true}')`;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("dispatch-with-old-history"),
          threadId,
          messageId: MessageId.make("fresh-input"),
          text: "Continue",
          dispatchMode: { type: "defer_start" },
        }),
      );
      const fresh = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
      });
      assert.isAbove(fresh.turnItems.at(-1)!.ordinal, 900);
      // Deletion reads transfer history separately to find side chats.
      yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
        WHERE target_thread_id = ${threadId}`;
      // Archiving reads every task of the thread to stop the ones still running.
      yield* sql`DELETE FROM orchestration_v2_projection_subagents
        WHERE subagent_id = 'obsolete-task'`;
      yield* sql`DELETE FROM orchestration_v2_projection_nodes WHERE node_id = 'obsolete-task'`;
      yield* sql`DELETE FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = 'obsolete-task-thread'`;
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-with-old-history"),
        threadId,
      });
      assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the store's read failure as the cause when a command projection fails", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const unreadableMessage = ThreadId.make("thread:control-unreadable-message");
    const unreadableRequest = ThreadId.make("thread:control-unreadable-request");
    for (const threadId of [unreadableMessage, unreadableRequest]) {
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project:control-unreadable"),
          title: "Unreadable",
          modelSelection,
        }),
      );
    }
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete-user', ${unreadableMessage}, NULL, NULL, 'user', 0, ${now}, ${now}, '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('request:unreadable', ${unreadableRequest}, 'node:unreadable', 'user-input', 'pending', ${now}, '{}')`;
    for (const command of [
      {
        type: "queue.resume",
        commandId: CommandId.make("resume-unreadable"),
        threadId: unreadableMessage,
      },
      {
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("dismiss-unreadable"),
        threadId: unreadableRequest,
        requestId: RuntimeRequestId.make("request:unreadable"),
      },
    ] as const) {
      const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.instanceOf(failure, OrchestratorProjectionError);
      assert.instanceOf(failure.cause, ProjectionStoreReadError);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("implements a proposed plan that the command projection leaves out", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:implement-plan");
    const planId = PlanId.make("plan:implement-plan");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-implement-plan"),
        threadId,
        projectId: ProjectId.make("project:implement-plan"),
        title: "Plan",
        modelSelection,
        interactionMode: "plan",
      }),
    );
    yield* projections.apply({
      id: EventId.make("plan:implement-plan"),
      type: "plan.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: planId,
        threadId,
        runId: null,
        nodeId: NodeId.make("node:implement-plan"),
        kind: "proposed_plan",
        status: "active",
        markdown: "# Plan\n\n1. Do the thing.",
      },
    });

    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("implement-plan"),
        threadId,
        messageId: MessageId.make("implement-plan-input"),
        text: "Implement the plan.",
        sourcePlanRef: { threadId, planId },
        dispatchMode: { type: "defer_start" },
      }),
    );

    assert.equal((yield* projections.getPlan(threadId, planId))?.status, "completed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settles only the stopped run's background work, once", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-binding");
    const providerThreadId = ProviderThreadId.make("provider-thread:settle-binding");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-settle-binding"),
        threadId,
        projectId: ProjectId.make("project:settle-binding"),
        title: "Settle binding",
        modelSelection,
      }),
    );
    yield* projections.apply({
      id: EventId.make("settle-binding:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThreadFixture({
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        appThreadId: threadId,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        createdAt: now,
      }),
    });
    const commandItem = (ordinal: number) => TurnItemId.make(`turn-item:settle-binding:${ordinal}`);
    for (const ordinal of [1, 2]) {
      const runId = RunId.make(`run:settle-binding:${ordinal}`);
      const attemptId = RunAttemptId.make(`attempt:settle-binding:${ordinal}`);
      const nodeId = NodeId.make(`node:settle-binding:${ordinal}`);
      const providerTurnId = ProviderTurnId.make(`provider-turn:settle-binding:${ordinal}`);
      yield* projections.apply({
        id: EventId.make(`settle-binding:run:${ordinal}`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`message:settle-binding:${ordinal}`),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:attempt:${ordinal}`),
        type: "run-attempt.created",
        threadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:turn:${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:item:${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: turnItemFixture({
          id: commandItem(ordinal),
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          ordinal: ordinal * 10,
          status: "running",
          title: `Background command ${ordinal}`,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: `sleep ${ordinal}`,
        }),
      });
    }
    const itemStatuses = Effect.map(projections.getThreadProjection(threadId), (projection) =>
      projection.turnItems
        .flatMap((item) => (item.type === "command_execution" ? [`${item.id}:${item.status}`] : []))
        .toSorted(),
    );
    const settle = {
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-run-1:background-work-settled"),
      threadId,
      providerThreadId,
      providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
    } as const;
    yield* orchestrator.dispatch(settle);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
    ]);

    const emptySettle = {
      ...settle,
      commandId: CommandId.make("stop-run-1-again:background-work-settled"),
    };
    const first = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(first.storedEvents, 0);
    yield* projections.apply({
      id: EventId.make("settle-binding:item:late"),
      type: "turn-item.updated",
      threadId,
      runId: RunId.make("run:settle-binding:1"),
      occurredAt: now,
      payload: turnItemFixture({
        id: commandItem(3),
        threadId,
        runId: RunId.make("run:settle-binding:1"),
        nodeId: NodeId.make("node:settle-binding:1"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
        ordinal: 30,
        status: "running",
        title: "Late background command",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "sleep 3",
      }),
    });
    const replayed = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(replayed.storedEvents, 0);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
      `${commandItem(3)}:running`,
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps delegated child pull-request links independent of the parent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:parent-pr");
    const projectId = ProjectId.make("project:parent-pr");
    const parentPullRequest = {
      projectId,
      repository: "pingdotgg/t3code",
      number: 123,
      url: "https://github.com/pingdotgg/t3code/pull/123",
    };
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-parent-pr"),
        threadId: parentThreadId,
        projectId,
        title: "Parent with a linked PR",
        modelSelection,
        branch: "feature/parent-pr",
        worktreePath: "/repo-worktree",
      }),
    );
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("link-parent-pr"),
      threadId: parentThreadId,
      linkedPullRequest: parentPullRequest,
    });
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("start-parent-pr"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:parent-pr"),
        text: "Delegate a review",
      }),
    );
    const parent = yield* projections.getThreadProjection(parentThreadId);
    const parentRun = parent.runs[0]!;
    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    yield* orchestrator
      .dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-parent-pr"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Review the changes",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.withTracer(tracer));
    // The child thread is created by this command; a failed span here reads as an error in traces.
    assert.deepEqual(failedSpans, []);
    // A receipt written before input fingerprints were stored remains replayable.
    const historical = yield* orchestrator.replayDelegatedTaskRequest(
      parentThreadId,
      CommandId.make("delegate-parent-pr"),
      "fingerprint",
    );
    assert.isTrue(historical?.replayed);
    const updatedParent = yield* projections.getThreadProjection(parentThreadId);
    assert.deepEqual(updatedParent.subagents[0]!.modelSelection, modelSelection);
    const childThreadId = updatedParent.subagents[0]!.childThreadId!;
    const child = yield* projections.getThreadProjection(childThreadId);
    assert.isNull(child.thread.linkedPullRequest);
    assert.deepEqual(child.thread.pullRequests, []);
    assert.equal(child.thread.branch, parent.thread.branch);
    assert.equal(child.thread.worktreePath, parent.thread.worktreePath);
    assert.equal(child.thread.lineage.parentThreadId, parentThreadId);

    const childPullRequest = {
      ...parentPullRequest,
      number: 456,
      url: "https://github.com/pingdotgg/t3code/pull/456",
    };
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("link-child-pr"),
      threadId: childThreadId,
      linkedPullRequest: childPullRequest,
    });
    const linkedChild = yield* projections.getThreadProjection(childThreadId);
    assert.deepEqual(linkedChild.thread.linkedPullRequest, childPullRequest);
    assert.deepEqual(
      linkedChild.thread.pullRequests?.map((link) => link.number),
      [456],
    );
    const parentAfterChildLink = yield* projections.getThreadProjection(parentThreadId);
    assert.deepEqual(parentAfterChildLink.thread.linkedPullRequest, parentPullRequest);
    assert.deepEqual(parentAfterChildLink.thread.pullRequests, parent.thread.pullRequests);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes the parent once when its delegated task asks a question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const parentThreadId = ThreadId.make("thread:question-parent");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-question-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:question"),
        title: "Parent",
        modelSelection,
      }),
    );
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("start-question-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:question-parent"),
        text: "Delegate the research",
      }),
    );
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const requestEvent = (
      eventId: string,
      requestId: string,
      responseCapability: "live" | "message" = "message",
      kind: "user_input" | "command" = "user_input",
      run = childRun,
    ) =>
      ({
        id: EventId.make(eventId),
        type: "runtime-request.updated",
        threadId: task.childThreadId!,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(requestId),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability:
            responseCapability === "live"
              ? { type: "live", providerSessionId: ProviderSessionId.make("session:question") }
              : { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      }) satisfies OrchestrationV2DomainEvent;
    const question = requestEvent("event:question", "request:question", "live");
    const asyncQuestion = requestEvent("event:async-question", "request:async-question");
    const answered = requestEvent("event:answered", "request:answered", "live");
    const approval = requestEvent("event:approval", "request:approval", "message", "command");
    const asyncQuestionItem: OrchestrationV2DomainEvent = {
      id: EventId.make("event:async-question-item"),
      type: "turn-item.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:async-question"),
        type: "user_input_request",
        threadId: task.childThreadId!,
        runId: childRun.id,
        nodeId: childRun.rootNodeId!,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "pending",
        title: null,
        requestId: asyncQuestion.payload.id,
        questions: [
          {
            id: "Which branch should I target?",
            header: "Branch",
            question: "Which branch should I target?",
            multiSelect: true,
            options: [{ label: "main", description: "Default branch" }],
          },
        ],
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    };
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [question, asyncQuestion, asyncQuestionItem, answered, approval],
    });

    yield* reactor.handle(question);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some(
        (message) => message.notification !== undefined,
      ),
    );
    yield* reactor.handle(asyncQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      1,
    );
    yield* reactor.handle(asyncQuestion);
    yield* reactor.handle(answered);
    yield* eventSink.write({
      events: [
        {
          ...answered,
          id: EventId.make("event:answered-resolved"),
          payload: { ...answered.payload, status: "resolved", resolvedAt: now },
        },
      ],
    });
    yield* reactor.handle(answered);
    yield* reactor.handle(approval);

    const wakes = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.include(wakes[0]?.text, "asked a question and is still working");
    assert.include(wakes[0]?.text, '"id":"Which branch should I target?"');
    assert.include(wakes[0]?.text, '"multiSelect":true');
    assert.include(wakes[0]?.text, "answers mapping each question id to a string");
    assert.notInclude(wakes[0]?.text, "Inline questions are incomplete or truncated");
    assert.deepEqual(
      wakes.map((message) => message.notification),
      [
        {
          source: {
            kind: "delegated_task",
            taskIds: [task.id],
            childThreadId: task.childThreadId!,
          },
          outcome: "updated",
          summary: 'Delegated task "Research the sources" has a question',
        },
      ],
    );

    const wakeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === wakes[0]!.id,
    )!;
    assert.equal(wakeRun.status, "queued");
    const resolved = {
      ...asyncQuestion,
      id: EventId.make("event:question-resolved"),
      payload: { ...asyncQuestion.payload, status: "resolved" as const, resolvedAt: now },
    };
    yield* eventSink.write({ events: [resolved] });
    yield* reactor.handle(resolved);
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === wakeRun.id,
      )?.status,
      "cancelled",
    );
    const parentCompleted = {
      id: EventId.make("event:question-parent-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...parentRun, status: "completed", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    for (const status of [
      "preparing",
      "starting",
      "running",
      "queued",
      "cancelled",
      "rolled_back",
      "interrupted",
    ] as const) {
      yield* reactor.handle({ ...parentCompleted, payload: { ...parentRun, status } });
    }
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
      2,
    );
    yield* eventSink.write({ events: [parentCompleted] });
    for (const state of ["disposed", "pending"] as const) {
      yield* eventSink.write({
        events: [
          testEvents.subagentUpdated({
            id: `event:question-task-${state}`,
            threadId: parentThreadId,
            occurredAt: now,
            payload: { ...task, completionDelivery: { state, observedByRunId: null } },
          }),
        ],
      });
      yield* reactor.handle(parentCompleted);
      if (state === "disposed") {
        assert.equal(
          (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
          2,
        );
      }
    }
    yield* reactor.handle(parentCompleted);
    const caughtUp = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.equal(caughtUp.length, 2);
    assert.equal(
      caughtUp.filter((message) => message.text.includes(`requestId ${question.payload.id}.`))
        .length,
      1,
    );
    assert.include(caughtUp[1]?.text, "is blocked on a question");
    assert.isFalse(
      caughtUp.some((message) => message.text.includes(`requestId ${answered.payload.id}.`)),
    );
    yield* reactor.handle(question);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      2,
    );
    const terminalQuestion = requestEvent(
      "event:terminal-question",
      "request:terminal-question",
      "live",
    );
    yield* eventSink.write({ events: [terminalQuestion] });
    yield* reactor.handle(terminalQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      3,
    );
    yield* eventSink.write({
      events: [
        testEvents.runUpdated({
          id: "event:question-parent-running-again",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parentRun, status: "running", completedAt: null },
        }),
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("terminal-question-wait-ended"),
      parentThreadId,
      taskId: task.id,
      completionWake: "always",
    });
    const upgradedQuestion = requestEvent(
      "event:upgraded-question",
      "request:upgraded-question",
      "live",
    );
    yield* eventSink.write({ events: [upgradedQuestion] });
    yield* reactor.handle(upgradedQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      4,
    );
    const waitDelivered = requestEvent("event:wait-delivered", "request:wait-delivered", "live");
    const waitDeliveredParentCompleted = {
      ...parentCompleted,
      id: EventId.make("event:wait-delivered-parent-completed"),
    };
    yield* eventSink.write({ events: [waitDelivered, waitDeliveredParentCompleted] });
    yield* reactor.handle(waitDeliveredParentCompleted);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some((message) =>
        message.text.includes(`requestId ${waitDelivered.payload.id}.`),
      ),
    );
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:question-followup"),
      events: [
        testEvents.runUpdated({
          id: "event:question-child-completed",
          threadId: task.childThreadId!,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        }),
        testEvents.subagentUpdated({
          id: "event:question-task-completed",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "Sources researched.",
            completedAt: now,
          },
        }),
      ],
    });
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("question-followup"),
        threadId: task.childThreadId!,
        messageId: MessageId.make("message:question-followup"),
        text: "Check the sources again",
      }),
    );
    const followup = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:question-followup",
    )!;
    assert.isDefined(followup.delegatedTaskId);
    assert.notEqual(followup.delegatedTaskId, task.id);
    const followupQuestion = requestEvent(
      "event:followup-question",
      "request:followup-question",
      "live",
      "user_input",
      followup,
    );
    const overflowQuestionItem: OrchestrationV2DomainEvent = {
      id: EventId.make("event:followup-question-item"),
      type: "turn-item.updated",
      threadId: task.childThreadId!,
      runId: followup.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:followup-question"),
        type: "user_input_request",
        threadId: task.childThreadId!,
        runId: followup.id,
        nodeId: followup.rootNodeId!,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "pending",
        title: null,
        requestId: followupQuestion.payload.id,
        questions: Array.from({ length: 12 }, (_, index) => ({
          id: `question-${index + 1}`,
          header: `Q${index + 1}`,
          question: `Question ${index + 1}: ${"detail ".repeat(45)}`,
          options: [
            { label: `Option ${index + 1}A`, description: "First detailed choice for this step" },
            { label: `Option ${index + 1}B`, description: "Second detailed choice for this step" },
          ],
        })),
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    };
    yield* eventSink.write({ events: [followupQuestion, overflowQuestionItem] });
    yield* reactor.handle(followupQuestion);
    const followupWake = (yield* projections.getThreadRecords(parentThreadId, [
      "messages",
    ])).messages.find((message) =>
      message.text.includes(`requestId ${followupQuestion.payload.id}`),
    )!;
    assert.include(followupWake.text, "Inline questions are incomplete or truncated.");
    assert.include(
      followupWake.text,
      `Read the full request first with hobotnica_pending_request action read, threadId ${task.childThreadId}, and requestId ${followupQuestion.payload.id}.`,
    );
    assert.deepEqual(followupWake.notification?.source, {
      kind: "delegated_task",
      taskIds: [followup.delegatedTaskId],
      childThreadId: task.childThreadId!,
    });
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect.each([false, true])(
  "drops a stale question wake (missed terminal event: %s)",
  (missedEvent) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make("thread:stale-question-parent");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create-stale-question-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:stale-question"),
          title: "Parent",
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("start-stale-question-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:stale-question-parent"),
          text: "Delegate the proof",
        }),
      );
      const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-stale-question-task"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Capture the proof",
        completionWake: "settled_only",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
      const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"]))
        .runs[0]!;
      const now = yield* DateTime.now;
      const question = {
        id: EventId.make("event:stale-question"),
        type: "runtime-request.updated",
        threadId: task.childThreadId!,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stale-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* eventSink.write({ events: [question] });
      yield* reactor.handle(question);
      const wake = (yield* projections.getThreadRecords(parentThreadId, [
        "messages",
      ])).messages.find((message) => message.notification !== undefined)!;
      const wakeRun = () =>
        projections
          .getThreadRecords(parentThreadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === wake.id)));
      assert.equal((yield* wakeRun())?.status, "queued");

      // The child finishes without ever resolving its message-capability question.
      const childCompleted = {
        id: EventId.make("event:stale-question-child-completed"),
        type: "run.updated",
        threadId: task.childThreadId!,
        runId: childRun.id,
        occurredAt: now,
        payload: { ...childRun, status: "completed", completedAt: now },
      } satisfies OrchestrationV2DomainEvent;
      const taskCompleted = {
        id: EventId.make("event:stale-question-task-completed"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...task, status: "completed", result: "Proof captured.", completedAt: now },
      } satisfies OrchestrationV2DomainEvent;
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:stale-question"),
        events: [childCompleted, taskCompleted],
      });
      yield* reactor.handle(childCompleted);
      if (missedEvent) {
        // An acknowledged result drops the task from the parent's command projection.
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("ack-stale-question-task"),
          parentThreadId,
          taskId: task.id,
          observedByRunId: parentRun.id,
        });
        // Persisted terminal state can predate the reactor subscription after restart.
        yield* projections.apply({
          id: EventId.make("event:stale-question-parent-finished"),
          type: "run.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-stale-question"),
          threadId: parentThreadId,
        });
      } else {
        yield* reactor.handle(taskCompleted);
      }
      assert.equal((yield* wakeRun())?.status, "cancelled");
      if (missedEvent) {
        const before = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.length;
        const delayedQuestion = {
          ...question,
          id: EventId.make("event:delayed-question"),
          payload: { ...question.payload, id: RuntimeRequestId.make("request:delayed-question") },
        };
        yield* eventSink.write({ events: [delayedQuestion] });
        yield* reactor.handle(delayedQuestion);
        // A stale delivery is accepted without starting work, not rejected.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("stale-question-redelivery"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:stale-question-redelivery"),
            text: "Answer the delegated question",
            notification: {
              source: {
                kind: "delegated_task",
                taskIds: [task.id],
                childThreadId: task.childThreadId!,
              },
              outcome: "updated",
              summary: "Delegated task has a question",
            },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          }),
        );
        assert.equal(
          (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.length,
          before,
        );
        return;
      }

      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("stale-question-followup"),
          threadId: task.childThreadId!,
          messageId: MessageId.make("message:stale-question-followup"),
          text: "Capture another proof",
        }),
      );
      const followup = (yield* projections.getThreadRecords(task.childThreadId!, [
        "runs",
      ])).runs.find((run) => run.userMessageId === "message:stale-question-followup")!;
      const followupQuestion = {
        ...question,
        id: EventId.make("event:stale-question-followup"),
        runId: followup.id,
        payload: {
          ...question.payload,
          id: RuntimeRequestId.make("request:stale-question-followup"),
          nodeId: followup.rootNodeId!,
        },
      };
      yield* eventSink.write({ events: [followupQuestion] });
      yield* reactor.handle(followupQuestion);
      const followupWake = (yield* projections.getThreadRecords(parentThreadId, [
        "runs",
      ])).runs.find(
        (run) =>
          run.userMessageId ===
          `message:delegated-task-question:${parentThreadId}:${followupQuestion.payload.id}`,
      )!;
      assert.equal(followupWake.status, "queued");
      yield* reactor.handle(taskCompleted);
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (run) => run.id === followupWake.id,
        )?.status,
        "queued",
      );
      yield* projections.apply({
        id: EventId.make("event:followup-question-parent-finished"),
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parentRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-followup-question"),
        threadId: parentThreadId,
      });
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (run) => run.id === followupWake.id,
        )?.status,
        "starting",
      );
    }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect.each([false, true])("rejects thread.create for an existing id (deleted: %s)", (deleted) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`thread:duplicate-create:${deleted}`);
    const create = {
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      importedNativeThread: {
        ref: { driver: adapter.driver, nativeId: "native-original", strength: "strong" },
      },
    } as const;
    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    yield* orchestrator.dispatch(create).pipe(Effect.withTracer(tracer));
    // The id check expects a miss; a failed span there reads as an error in Tempo.
    assert.deepEqual(failedSpans, []);
    if (deleted) {
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`delete:${threadId}`),
        threadId,
      });
    }
    const before = yield* projections.getThread(threadId);
    assert.isNotNull(before.activeProviderThreadId);
    assert.equal(before.deletedAt !== null, deleted);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    yield* TestClock.adjust("1 second");
    const duplicate = {
      ...create,
      commandId: CommandId.make(`duplicate:${threadId}`),
      title: "Replacement",
      importedNativeThread: undefined,
    };
    const outcome = yield* orchestrator.dispatch(duplicate).pipe(Effect.result);
    assert.ok(Result.isFailure(outcome), "duplicate create must be rejected");
    const refused = outcome.failure;
    assert.equal(refused._tag, "OrchestratorThreadAlreadyExistsError");
    assert.equal(refused.message, `Thread ${threadId} already exists. Use a new thread id.`);
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
    const retried = yield* orchestrator.dispatch(duplicate).pipe(Effect.flip);
    assert.equal(retried._tag, "OrchestratorCommandPreviouslyRejectedError");
    assert.include(retried.message, refused.message);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("starts, finishes and follows up a task without reading the parent's history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:long-parent");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-long-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:long-parent"),
        title: "Parent",
        modelSelection,
      }),
    );
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("start-long-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:long-parent"),
        text: "Delegate the work",
      }),
    );
    const parent = yield* projections.getThreadRecords(parentThreadId, [
      "runs",
      "attempts",
      "providerThreads",
    ]);
    const parentRun = parent.runs[0]!;
    const providerTurnId = ProviderTurnId.make("provider-turn:long-parent");
    const nativeRef = (nativeId: string) => ({
      driver: adapter.driver,
      nativeId,
      strength: "strong" as const,
    });
    for (const event of [
      {
        type: "provider-thread.updated",
        payload: { ...parent.providerThreads[0]!, nativeThreadRef: nativeRef("native:parent") },
      },
      // A steered run: its attempt points at a provider turn that another attempt started.
      {
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId: parentRun.providerThreadId!,
          nodeId: parentRun.rootNodeId!,
          runAttemptId: null,
          nativeTurnRef: nativeRef("native:parent:turn"),
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
      { type: "run-attempt.updated", payload: { ...parent.attempts[0]!, providerTurnId } },
    ] as const) {
      yield* projections.apply({
        ...event,
        id: EventId.make(`event:long-parent:${event.type}`),
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
      });
    }

    // Keep the statements of the task start, finish and follow-up, not of the recovery around them.
    const taskSpans = [
      "orchestrationV2.dispatch.delegatedTaskRequest",
      "Orchestrator.finalizeAppOwnedSubagent",
      "test.followUp",
    ];
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const recordStatements = Effect.provideService(
      Statement.CurrentTransformer,
      (statement, _make, _fiber, span) => {
        for (
          let parent = Option.some<Tracer.AnySpan>(span);
          Option.isSome(parent) && parent.value._tag === "Span";
          parent = parent.value.parent
        ) {
          if (taskSpans.includes(parent.value.name)) {
            statements.push(statement.compile());
            break;
          }
        }
        return Effect.succeed(statement);
      },
    );
    yield* orchestrator
      .dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-long-parent"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(recordStatements);
    const started = yield* projections.getThreadRecords(parentThreadId, ["subagents", "turnItems"]);
    const task = started.subagents[0]!;
    const childThreadId = task.childThreadId!;
    assert.equal(
      started.turnItems.find((item) => item.type === "subagent")?.providerTurnId,
      providerTurnId,
    );
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "contextTransfers"]);
    const spawnPoint = child.contextTransfers[0]?.sourcePoint;
    assert.deepEqual(
      [spawnPoint?.providerThreadRef, spawnPoint?.providerTurnRef],
      [nativeRef("native:parent"), nativeRef("native:parent:turn")],
    );

    // The run listener skips reconcile commands, so the recovery below finishes the task here.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:long-parent"),
      events: [
        testEvents.runUpdated({
          id: "event:long-parent:child-completed",
          threadId: childThreadId,
          runId: child.runs[0]!.id,
          occurredAt: now,
          payload: { ...child.runs[0]!, status: "completed", completedAt: now },
        }),
      ],
    });
    yield* orchestrator.recoverDelegatedTasks.pipe(recordStatements);
    const finished = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "nodes",
      "turnItems",
      "runs",
    ]);
    assert.deepEqual(
      [
        finished.subagents[0]?.status,
        finished.subagents[0]?.completionDelivery?.state,
        finished.nodes.find((node) => node.id === task.id)?.status,
        finished.turnItems.find((item) => item.type === "subagent")?.status,
        finished.runs[0]?.delegatedCompletion?.delivery?.taskIds,
      ],
      ["completed", "claimed", "completed", "completed", [task.id]],
    );

    // A person's follow-up to the finished child binds a new task to the parent's running run.
    yield* orchestrator
      .dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("follow-up-long-parent"),
          threadId: childThreadId,
          messageId: MessageId.make("message:long-parent:follow-up"),
          text: "One more thing",
        }),
      )
      .pipe(Effect.withSpan("test.followUp"), recordStatements);
    const followedUp = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "turnItems",
    ]);
    const followUp = followedUp.subagents.find((candidate) => candidate.id !== task.id);
    assert.deepEqual(
      [
        followUp?.runId,
        followedUp.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === followUp?.id,
        )?.providerTurnId,
      ],
      [parentRun.id, providerTurnId],
    );

    // Start, finish and follow-up read the task's own records and the run it binds to, so their VM
    // steps, which are deterministic, must stay flat on a copy with a long parent history. Left out:
    // the counts that number the task and its wake, which walk one index.
    const copyPath = "file:/delegated-task-reads?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    const reads = statements.filter(
      ([query]) => /^\s*(SELECT|WITH)\b/.test(query) && !query.includes("COUNT(*)"),
    );
    const readSteps = () =>
      reads.reduce((steps, [query, params]) => {
        const statement = copy.prepare(query);
        statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
        return steps + statement.stat("vmStep");
      }, 0);
    const shortSteps = readSteps();
    assert.isAbove(shortSteps, 0);
    const addHistory = (table: string, key: string, renamed: ReadonlyArray<string> = []) => {
      const name = `orchestration_v2_projection_${table}`;
      const columns = copy
        .prepare(`SELECT name FROM pragma_table_info('${name}')`)
        .all()
        .map((column) => String(column.name));
      const values = columns.map((column) =>
        column === key || renamed.includes(column)
          ? `CASE WHEN ${column} = '${parentThreadId}' THEN ${column} ELSE ${column} || ':history:' || history.n END`
          : column === "ordinal"
            ? "ordinal + history.n"
            : column,
      );
      copy.exec(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 300)
        INSERT INTO ${name} (${columns.join(", ")})
        SELECT ${values.join(", ")} FROM ${name}, history
        WHERE '${parentThreadId}' IN (${columns.filter((column) => column.endsWith("thread_id")).join(", ")})`);
    };
    addHistory("nodes", "node_id");
    addHistory("turn_items", "turn_item_id", ["node_id"]);
    addHistory("subagents", "subagent_id", ["child_thread_id"]);
    addHistory("context_transfers", "context_transfer_id", [
      "source_thread_id",
      "target_thread_id",
    ]);
    addHistory("runs", "run_id");
    // The history's runs have ended; only the parent's own run is still going.
    copy.exec(`UPDATE orchestration_v2_projection_runs
      SET status = 'completed', completed_at = requested_at WHERE run_id LIKE '%:history:%'`);
    addHistory("run_attempts", "attempt_id", ["run_id"]);
    addHistory("messages", "message_id");
    addHistory("provider_turns", "provider_turn_id", ["run_attempt_id"]);
    assert.isAtMost(readSteps(), shortSteps * 1.1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records a secret card without reading the thread's history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:long-cards");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-long-cards"),
        threadId,
        projectId: ProjectId.make("project:long-cards"),
        title: "Cards",
        modelSelection,
      }),
    );
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("start-long-cards"),
        threadId,
        messageId: MessageId.make("message:long-cards"),
        text: "Ask for a token",
      }),
    );
    const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const providerTurnId = ProviderTurnId.make("provider-turn:long-cards");
    yield* projections.apply({
      id: EventId.make("event:long-cards:provider-turn"),
      type: "provider-turn.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const cardSpans = ["orchestrationV2.dispatch.secretRequestRecord"];
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const recordStatements = Effect.provideService(
      Statement.CurrentTransformer,
      (statement, _make, _fiber, span) => {
        for (
          let parent = Option.some<Tracer.AnySpan>(span);
          Option.isSome(parent) && parent.value._tag === "Span";
          parent = parent.value.parent
        ) {
          if (cardSpans.includes(parent.value.name)) {
            statements.push(statement.compile());
            break;
          }
        }
        return Effect.succeed(statement);
      },
    );
    const card = {
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId!,
      reason: "Needed for the work",
    };
    yield* orchestrator
      .dispatch({
        ...card,
        type: "secret_request.record",
        commandId: CommandId.make("record-long-cards:secret"),
        turnItemId: TurnItemId.make("item:long-cards:secret"),
        label: "Token",
        secretStatus: "pending",
      })
      .pipe(recordStatements);
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["secret_request"],
    });
    assert.deepEqual(
      turnItems.map((item) => [item.type, item.providerTurnId]),
      [["secret_request", providerTurnId]],
    );

    // A card reads its own run, so the rows and VM steps of its reads, which are deterministic,
    // must stay flat on a copy where the thread has thousands of older runs.
    const copyPath = "file:/card-reads?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    const replay = () =>
      statements
        .filter(([query]) => /^\s*(SELECT|WITH)\b/.test(query))
        .reduce(
          (total, [query, params]) => {
            const statement = copy.prepare(query);
            const rows = statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return {
              rows: total.rows + rows.length,
              steps: total.steps + statement.stat("vmStep"),
            };
          },
          { rows: 0, steps: 0 },
        );
    const short = replay();
    const history: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
      ["runs", "run_id", []],
      ["run_attempts", "attempt_id", ["run_id"]],
      ["nodes", "node_id", ["run_id"]],
      ["provider_turns", "provider_turn_id", ["run_attempt_id"]],
    ];
    for (const [table, key, renamed] of history) {
      const name = `orchestration_v2_projection_${table}`;
      const columns = copy
        .prepare(`SELECT name FROM pragma_table_info('${name}')`)
        .all()
        .map((column) => String(column.name));
      const values = columns.map((column) =>
        column === key || renamed.includes(column)
          ? `${column} || ':history:' || history.n`
          : column === "ordinal"
            ? "ordinal + history.n"
            : column,
      );
      copy.exec(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 2000)
        INSERT INTO ${name} (${columns.join(", ")})
        SELECT ${values.join(", ")} FROM ${name}, history WHERE thread_id = '${threadId}'`);
    }
    const long = replay();
    assert.equal(long.rows, short.rows);
    assert.isAtMost(long.steps, short.steps * 1.1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replays a thread.create receipt without changing the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:create-receipt-replay");
    const create = {
      type: "thread.create",
      commandId: CommandId.make("create:receipt-replay"),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    } as const;
    const original = yield* orchestrator.dispatch(create);
    const before = yield* projections.getThread(threadId);
    const replayed = yield* orchestrator.dispatch(create);
    assert.equal(replayed.sequence, original.sequence);
    // Marked so client analytics do not count the retry again.
    assert.deepEqual(replayed, { ...original, replayed: true });
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), original.sequence);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("explicit settle commits atomically and stays idempotent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:settle-explicit");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-settle-explicit"),
        threadId,
        projectId: ProjectId.make("project:settle-explicit"),
        title: "Settled thread",
        modelSelection,
      }),
    );
    const now = yield* DateTime.now;
    yield* TestClock.adjust("1 second");
    const settledAt = yield* DateTime.now;
    const commandId = CommandId.make("settle-explicit");
    yield* orchestrator.dispatch({ type: "thread.settle", commandId, threadId });
    const expected = {
      settledOverride: "settled",
      settledAt,
      updatedAt: settledAt,
    } as const;
    const committed = yield* events.readByCommandId({ commandId }).pipe(Stream.runCollect);
    assert.lengthOf(committed, 1);
    assert.equal(committed[0]?.event.type, "thread.settled");
    assert.deepInclude(committed[0]?.event.payload, expected);
    const settled = yield* projections.getThreadShell(threadId);
    assert.deepInclude(settled, expected);
    assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, expected);

    yield* TestClock.adjust("1 second");
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-again"),
      threadId,
    });
    assert.deepEqual(yield* projections.getThreadShell(threadId), settled);
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("unsettle-after-settle"),
      threadId,
      reason: "user",
    });
    const active = { settledOverride: "active", settledAt: null } as const;
    assert.deepInclude(yield* projections.getThreadShell(threadId), active);
    assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, active);

    // Undo of a settle restores the cleared Active anchor instead of stamping a new one.
    for (const restoreUnsettledAt of [DateTime.formatIso(now), null]) {
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-before-undo-${restoreUnsettledAt}`),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`undo-settle-${restoreUnsettledAt}`),
        threadId,
        reason: "user",
        restoreUnsettledAt,
      });
      const { unsettledAt, ...restored } = (yield* projections.getThreadShell(threadId))!;
      assert.deepInclude(restored, active);
      assert.deepEqual(unsettledAt ?? null, restoreUnsettledAt === null ? null : now);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("dispatch records the command outcome and its duration", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const successes = Metric.value(
      Metric.withAttributes(orchestrationCommandsTotal, {
        commandType: "thread.create",
        outcome: "success",
      }),
    );
    const durations = Metric.value(
      Metric.withAttributes(orchestrationCommandDuration, { commandType: "thread.create" }),
    );
    const successesBefore = (yield* successes).count;
    const durationsBefore = (yield* durations).count;

    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-dispatch-metrics"),
        threadId: ThreadId.make("thread:dispatch-metrics"),
        projectId: ProjectId.make("project:dispatch-metrics"),
        title: "Dispatch metrics",
        modelSelection,
      }),
    );

    assert.strictEqual((yield* successes).count - successesBefore, 1);
    assert.strictEqual((yield* durations).count - durationsBefore, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a user message dispatched first stays run 1 when its lineage read is slow", () => {
  const threadId = ThreadId.make("thread:dispatch-order");
  // A file database serves projection reads from a reader worker, so the lineage read a user
  // dispatch makes before taking the thread lock can yield. This gate holds it open instead.
  const lineageReadEntered = Deferred.makeUnsafe<void>();
  const lineageReadRelease = Deferred.makeUnsafe<void>();
  let gateArmed = false;
  const layerGatedLineageRead = ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-order" },
    ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]),
    {
      runEffectWorker: false,
      wrapProjectionStore: (store) => ({
        ...store,
        getThread: (id) => {
          if (!gateArmed || id !== threadId) return store.getThread(id);
          gateArmed = false;
          return Deferred.succeed(lineageReadEntered, undefined).pipe(
            Effect.andThen(Deferred.await(lineageReadRelease)),
            Effect.andThen(store.getThread(id)),
          );
        },
      }),
    },
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-dispatch-order"),
        threadId,
        projectId: ProjectId.make("project:dispatch-order"),
        title: "Dispatch order",
        modelSelection,
      }),
    );
    const message = (id: string, createdBy: "user" | "agent") =>
      orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          dispatchMode: { type: "defer_start" },
          createdBy,
          creationSource: createdBy === "user" ? "web" : "server",
        }),
      );

    gateArmed = true;
    const user = yield* message("message:user-first", "user").pipe(Effect.forkChild);
    yield* Deferred.await(lineageReadEntered);
    // Agent messages skip the lineage read, so this one would take a free thread lock first.
    const agent = yield* message("message:agent-second", "agent").pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(lineageReadRelease, undefined);
    yield* Fiber.join(agent);
    yield* Fiber.join(user);

    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      runs.toSorted((left, right) => left.ordinal - right.ordinal).map((run) => run.userMessageId),
      [MessageId.make("message:user-first"), MessageId.make("message:agent-second")],
    );
  }).pipe(Effect.provide(layerGatedLineageRead));
});

it.effect("queued-message commands read a long thread's history without walking all of it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:long-history-reads");
    const driver = ProviderDriverKind.make("codex");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-long-history-reads"),
        threadId,
        projectId: ProjectId.make("project:long-history-reads"),
        title: "Long history",
        modelSelection,
      }),
    );
    const providerThreadId = ProviderThreadId.make("provider-thread:long-history-reads");
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: providerThreadFixture({
        id: providerThreadId,
        appThreadId: threadId,
        driver,
        providerInstanceId: instanceId,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 4,
        createdAt: now,
        pendingBackgroundTasks: [],
      }),
    });
    const dispatch = (name: string) =>
      orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`dispatch:long-history-reads:${name}`),
          threadId,
          messageId: MessageId.make(`message:long-history-reads:${name}`), // A compacting target lets promote skip it without a live provider session.
          text: name === "active" ? "/compact" : `Request ${name}`,
          dispatchMode: { type: "defer_start" },
        }),
      );
    const nextOrdinal = Effect.gen(function* () {
      const [row] = yield* sql<{ readonly ordinal: number }>`
        SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
      return row!.ordinal;
    });
    // Settled history: each run leaves completed leaf nodes, tool output and a reply.
    for (const name of ["1", "2", "3", "active"]) {
      yield* dispatch(name);
      const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      const active = name === "active";
      yield* projections.apply({
        id: EventId.make(`event:long-history-reads:${name}:run`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          providerThreadId,
          status: active ? "running" : "completed",
          queuePosition: null,
          startedAt: now,
          completedAt: active ? null : now,
        },
      });
      if (active) continue;
      for (const kind of ["tool_call", "assistant_message"] as const) {
        const nodeId = NodeId.make(`node:long-history-reads:${name}:${kind}`);
        yield* projections.apply({
          id: EventId.make(`event:${nodeId}`),
          type: "node.updated",
          threadId,
          runId: run.id,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: run.id,
            rootNodeId: run.rootNodeId!,
            parentNodeId: run.rootNodeId,
            kind,
            status: "completed",
            countsForRun: false,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: now,
          },
        });
      }
      const replyId = MessageId.make(`message:long-history-reads:${name}:reply`);
      yield* projections.apply({
        id: EventId.make(`event:${replyId}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: messageFixture({
          id: replyId,
          threadId,
          runId: run.id,
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          createdBy: "agent",
          creationSource: "server",
          role: "assistant",
          text: `Reply ${name}`,
          createdAt: now,
        }),
      });
      const itemBase = {
        threadId,
        runId: run.id,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      for (const item of [
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:command`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:tool_call`),
          ordinal: yield* nextOrdinal,
          title: "command",
          type: "command_execution" as const,
          input: "cat build.log",
        },
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:reply`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          ordinal: yield* nextOrdinal,
          title: null,
          type: "assistant_message" as const,
          messageId: replyId,
          text: `Reply ${name}`,
          streaming: false,
        },
      ]) {
        yield* projections.apply({
          id: EventId.make(`event:${item.id}`),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          nodeId: item.nodeId,
          driver,
          occurredAt: now,
          payload: item,
        });
      }
    }
    const activeRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    // Stop needs a live provider turn to interrupt.
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:active-turn"),
      type: "provider-turn.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:long-history-reads"),
        providerThreadId,
        nodeId: activeRun.rootNodeId!,
        runAttemptId: activeRun.activeAttemptId!,
        nativeTurnRef: { driver, nativeId: "native:long-history-reads", strength: "strong" },
        ordinal: 4,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      // Row reads and the message-ordering pass; a MAX(ordinal) probe reads one index entry.
      if (/_(nodes|turn_items)\b/.test(compiled[0]) && /payload_json|GROUP BY/.test(compiled[0])) {
        statements.push(compiled);
      }
      return Effect.succeed(statement);
    };
    const historyWalks = Effect.fnUntraced(function* (commandType: string) {
      const walks: Array<string> = [];
      for (const [query, params] of statements.splice(0)) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        for (const { detail } of plan) {
          // A history-sized read: an ordering pass over every message item for a narrowed
          // message read, or a node/turn-item row search bounded by nothing but the thread.
          // Walking only a covering index's ids reads no payloads. Stop still loads every
          // message, so its ordering pass is no larger than that read.
          if (
            (detail.includes("TEMP B-TREE FOR GROUP BY") && query.includes("json_each")) ||
            (/^SEARCH .*(node|turn_item).* \(thread_id=\?\)$/.test(detail) &&
              !detail.includes("USING COVERING INDEX") &&
              // That full ordering pass, through an index that holds only message items.
              !(detail.includes("message_ordinal_idx") && !query.includes("json_each"))) ||
            // Every active run in the environment, not only this thread's.
            /^SEARCH .*runs.* \(status=\?\)$/.test(detail) ||
            // A status-filtered read that fetches every typed row to check its status.
            (/^SEARCH .*turn_items USING INDEX .* \(thread_id=\? AND type=\?\)$/.test(detail) &&
              query.includes("status IN"))
          ) {
            walks.push(`${commandType}: ${detail}\n  in: ${query.replace(/\s+/g, " ").trim()}`);
          }
        }
      }
      return walks;
    });
    const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Statement.CurrentTransformer, observe));

    yield* observed(dispatch("queued"));
    const walks = yield* historyWalks("message.dispatch");
    const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(queuedRun.status, "queued");
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit:long-history-reads"),
        threadId,
        runId: queuedRun.id,
        text: "Request queued, edited",
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.edit")));
    yield* observed(
      orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote:long-history-reads"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: activeRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-message.promote-to-steer")));
    yield* dispatch("cancelled");
    const cancelledRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(cancelledRun.status, "queued");
    statements.splice(0);
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel:long-history-reads"),
        threadId,
        runId: cancelledRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.cancel")));
    yield* observed(
      orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:long-history-reads"),
        threadId,
        runId: activeRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("run.interrupt")));

    const after = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      after.messages.filter((message) => message.role === "user").map((message) => message.text),
      [
        "Request 1",
        "Request 2",
        "Request 3",
        "/compact",
        "Request cancelled",
        "Request queued, edited",
      ],
    );
    assert.deepEqual(
      after.providerThreads.map((providerThread) => providerThread.id),
      [providerThreadId],
    );
    assert.deepEqual(walks, [], walks.join("\n"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a running provider-turn update reads only the thread's queued and running runs", () =>
  Effect.gen(function* () {
    const runsReads = yield* Deferred.make<ReturnType<Statement.Statement<unknown>["compile"]>>();
    let armed = false;
    // The deferred-steer reactor runs in a fiber forked by the layer, so observe at layer level.
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      return armed && /FROM orchestration_v2_projection_runs\b/.test(compiled[0])
        ? Deferred.succeed(runsReads, compiled).pipe(Effect.as(statement))
        : Effect.succeed(statement);
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:deferred-steer-reads");
      const driver = ProviderDriverKind.make("codex");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create-deferred-steer-reads"),
          threadId,
          projectId: ProjectId.make("project:deferred-steer-reads"),
          title: "Deferred steer reads",
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("dispatch:deferred-steer-reads"),
          threadId,
          messageId: MessageId.make("message:deferred-steer-reads"),
          text: "Request",
          dispatchMode: { type: "defer_start" },
        }),
      );
      const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      const providerThreadId = ProviderThreadId.make("provider-thread:deferred-steer-reads");
      yield* eventSink.write({
        events: [
          testEvents.runUpdated({
            id: "event:deferred-steer-reads:run",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, providerThreadId, status: "running", queuePosition: null },
          }),
        ],
      });
      armed = true;
      yield* eventSink.write({
        events: [
          testEvents.providerTurnUpdated({
            id: "event:deferred-steer-reads:turn",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("provider-turn:deferred-steer-reads"),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId!,
              nativeTurnRef: {
                driver,
                nativeId: "native:deferred-steer-reads",
                strength: "strong",
              },
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          }),
        ],
      });
      const [query, params] = yield* Deferred.await(runsReads);
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      // Every run the thread ever had, when only queued steers and the running run matter.
      assert.isFalse(
        plan.some(({ detail }) => /^SEARCH .*runs.* \(thread_id=\?\)$/.test(detail)),
        `${plan.map(({ detail }) => detail).join("\n")}\n  in: ${query.replace(/\s+/g, " ").trim()}`,
      );
    }).pipe(
      Effect.provide(
        layerTest.pipe(Layer.provide(Layer.succeed(Statement.CurrentTransformer, observe))),
      ),
    );
  }),
);

it.effect(
  "a delegated child's run end reads the parent's runs no matter how many deliveries it has open",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:busy-coordinator");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create-busy-coordinator"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:busy-coordinator"),
          title: "Coordinator",
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("start-busy-coordinator"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:busy-coordinator"),
          text: "Delegate the work",
        }),
      );
      const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-busy-coordinator"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* projections.getThreadRecords(parentThreadId, ["subagents"]))
        .subagents[0]!;
      const childThreadId = task.childThreadId!;
      const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;

      const runReads: Array<string> = [];
      const recordRunReads = Effect.provideService(
        Statement.CurrentTransformer,
        (statement, _make, _fiber, _span) => {
          const [query, params] = statement.compile();
          if (
            query.includes("FROM orchestration_v2_projection_runs") &&
            params.includes(parentThreadId)
          )
            runReads.push(query);
          return Effect.succeed(statement);
        },
      );
      const captureReads = Effect.gen(function* () {
        runReads.length = 0;
        yield* orchestrator
          .recoverDelegatedTask(childThreadId, { completedRunId: childRun.id })
          .pipe(recordRunReads);
        return runReads.length;
      });
      const quietParent = yield* captureReads;

      // Completion wakes queued behind the coordinator's own work, each with a delivery still open.
      for (let index = 0; index < 40; index++) {
        const runId = RunId.make(`run:busy-coordinator:wake:${index}`);
        yield* projections.apply({
          id: EventId.make(`event:busy-coordinator:wake:${index}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId,
          occurredAt: now,
          payload: {
            ...parentRun,
            id: runId,
            ordinal: parentRun.ordinal + index + 1,
            status: "queued",
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: {
                generation: 1,
                messageId: MessageId.make(`message:busy-coordinator:wake:${index}`),
                taskIds: [NodeId.make(`task:busy-coordinator:other:${index}`)],
              },
            },
          },
        });
      }
      assert.equal(yield* captureReads, quietParent);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("reads one timeout claim per owned restart and none for later direct work", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:restart-read-parent");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create-restart-read-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:restart-read"),
        title: "Parent",
        modelSelection,
      }),
    );
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("start-restart-read-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:restart-read-parent"),
        text: "Delegate the work",
      }),
    );
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
    const parentRun = parent.runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-restart-read"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      executionTimeoutMs: 1_000,
    });
    const task = (yield* projections.getThreadRecords(parentThreadId, ["subagents"])).subagents[0]!;
    const child = yield* projections.getThreadRecords(task.childThreadId!, ["runs"]);
    const owned = child.runs[0]!;
    const { delegatedTaskId: _taskId, ...unbound } = owned;
    const direct = { ...unbound, id: RunId.make("run:restart-read-direct"), ordinal: 2 };
    const now = yield* DateTime.now;
    yield* projections.apply(
      testEvents.runUpdated({
        id: "event:restart-read-direct",
        threadId: child.thread.id,
        runId: direct.id,
        occurredAt: now,
        payload: direct,
      }),
    );
    const claimReads: unknown[] = [];
    const captureClaimReads = Effect.provideService(Statement.CurrentTransformer, (statement) => {
      const [query, params] = statement.compile();
      if (query.includes("SELECT 1 FROM orchestration_v2_projection_task_timeouts"))
        claimReads.push(...params);
      return Effect.succeed(statement);
    });
    for (const [thread, source, expected] of [
      [parent.thread, parentRun, []],
      [child.thread, direct, []],
      [child.thread, owned, [task.id]],
    ] as const) {
      yield* restartStopRequested(
        projections.getThreadRecords,
        orchestrator.isTaskTimeoutClaimed,
        thread,
        source,
        [...child.runs, direct],
      ).pipe(captureClaimReads);
      assert.deepEqual(claimReads.splice(0), [...expected]);
      yield* orchestrator
        .dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`command:restart-read:${source.id}`),
            threadId: thread.id,
            messageId: MessageId.make(`message:restart-read:${source.id}`),
            text: "Continue where you left off.",
            restartContinuationOfRunId: source.id,
          }),
        )
        .pipe(captureClaimReads);
      assert.deepEqual(claimReads.splice(0), [...expected]);
    }
  }).pipe(Effect.provide(layerTest)),
);

/** A copy of `value` whose `id` getter counts its reads. */
const countingIdReads = <T extends { readonly id: string }>(
  value: T,
  reads: { count: number },
): T =>
  Object.defineProperty({ ...value }, "id", {
    enumerable: true,
    get: () => {
      reads.count += 1;
      return value.id;
    },
  });

// The owner's active attempt is the newest and no provider turn is tagged with it, so the lookup
// falls back to the turn the attempt names. The last two turns are untagged and share one id.
it.each([
  { ownerAttempt: "names no provider turn", providerTurnId: null, findsFirstLegacy: false },
  {
    ownerAttempt: "names a provider turn listed twice",
    providerTurnId: "legacy",
    findsFirstLegacy: true,
  },
  { ownerAttempt: "is missing", providerTurnId: null, findsFirstLegacy: false },
] as const)(
  "finds a run's provider turn in at most 2·(T + A) id reads when its attempt $ownerAttempt",
  ({ ownerAttempt, providerTurnId, findsFirstLegacy }) => {
    const size = 2_000;
    const reads = { count: 0 };
    const providerThreadId = ProviderThreadId.make("provider-thread:lookup");
    const attempts = Array.from({ length: size }, (_, index) =>
      countingIdReads<OrchestrationV2RunAttempt>(
        {
          id: RunAttemptId.make(`attempt:lookup:${index}`),
          runId: RunId.make(`run:lookup:${index}`),
          attemptOrdinal: 1,
          rootNodeId: NodeId.make(`node:lookup:${index}`),
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId:
            index < size - 1
              ? ProviderTurnId.make(`provider-turn:lookup:${index}`)
              : providerTurnId === null
                ? null
                : ProviderTurnId.make(`provider-turn:lookup:${providerTurnId}`),
          reason: "initial",
          status: index < size - 1 ? "completed" : "pending",
          startedAt: null,
          completedAt: null,
        },
        reads,
      ),
    );
    const providerTurns = Array.from({ length: size }, (_, index) => {
      const untagged = index >= size - 2;
      return countingIdReads<OrchestrationV2ProviderTurn>(
        {
          id: ProviderTurnId.make(`provider-turn:lookup:${untagged ? "legacy" : index}`),
          providerThreadId,
          nodeId: NodeId.make(`node:lookup:${index}`),
          runAttemptId: untagged ? null : RunAttemptId.make(`attempt:lookup:${index}`),
          nativeTurnRef: null,
          ordinal: index + 1,
          status: "completed",
          startedAt: null,
          completedAt: null,
        },
        reads,
      );
    });
    const owner: OrchestrationV2Run = runFixture({
      id: RunId.make(`run:lookup:${size - 1}`),
      threadId: ThreadId.make("thread:lookup"),
      ordinal: size,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make("message:lookup"),
      rootNodeId: NodeId.make(`node:lookup:${size - 1}`),
      activeAttemptId:
        ownerAttempt === "is missing"
          ? RunAttemptId.make("attempt:lookup:missing")
          : RunAttemptId.make(`attempt:lookup:${size - 1}`),
      status: "starting",
      requestedAt: DateTime.makeUnsafe(0),
    });

    const turn = providerTurnForRun({ attempts, providerTurns }, owner);

    assert.strictEqual(turn, findsFirstLegacy ? providerTurns[size - 2] : undefined);
    assert.isAtMost(reads.count, 2 * (size + size));
  },
);

it.effect.each(["failed preparation", "transient preflight", "transient failure read"] as const)(
  "recovers a drain-held prompt after %s",
  (scenario) => {
    let failRead = false;
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name: "drain-recovery" },
      ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]),
      {
        runEffectWorker: false,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) => {
            if (!failRead) return store.getThreadRecords(threadId, fields, filter);
            failRead = false;
            return Effect.fail(new ProjectionStoreReadError({ threadId }));
          },
        }),
      },
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:drain-recovery");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create-drain-recovery"),
          threadId,
          projectId: ProjectId.make("project:drain-recovery"),
          title: "Drain",
          modelSelection,
        }),
      );
      if (scenario !== "transient preflight") {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("prepare"),
            threadId,
            messageId: MessageId.make("prepare"),
            text: "Prepare",
            dispatchMode: {
              type: "defer_start",
              workspaceStrategy: { type: "worktree", baseRef: "main" },
            },
          }),
        );
      }
      yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("queued"),
          threadId,
          messageId: MessageId.make("queued"),
          text: "Queued",
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(runs.at(-1)?.drainHeld, true);
      if (scenario !== "transient preflight") {
        const fail = orchestrator.dispatch({
          type: "prepared-run.fail",
          commandId: CommandId.make("fail"),
          threadId,
          runId: runs[0]!.id,
          failure: { class: "unknown", message: "No worktree", code: null, retryable: false },
        });
        if (scenario === "transient failure read") {
          failRead = true;
          assert.equal((yield* fail.pipe(Effect.flip))._tag, "OrchestratorProjectionError");
        }
        yield* fail;
      }
      yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;
      failRead = scenario === "transient preflight";
      yield* orchestrator.resumeQueuedRun(threadId);
      const last = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1);
      if (scenario !== "transient preflight") {
        assert.deepInclude(last, { status: "queued", queueHeld: true, drainHeld: false });
      } else {
        assert.equal(last?.status, "starting");
      }
    }).pipe(Effect.provide(Layer.merge(layer, SqliteTestkit.layerMemory)));
  },
);
