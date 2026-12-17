import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { makeStubAdapter } from "../../testUtils/layers.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/codexIdentity.ts";
import { EffectOutboxV2 } from "../EffectOutbox.ts";
import { OrchestratorV2 } from "../Orchestrator.ts";
import { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { commands, events, turnItemFixture } from "../testkit/OrchestrationBuilders.ts";
import { replayHarnessLayer } from "../testkit/ProviderReplayHarness.ts";

const adapter = makeStubAdapter("No provider needed");
it.effect("refuses unusable live answers before resolving the request or enqueueing delivery", () =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const store = yield* ProjectionStoreV2;
    const outbox = yield* EffectOutboxV2;
    const threadId = ThreadId.make("thread:question");
    const requestId = RuntimeRequestId.make("request:question");
    const nodeId = NodeId.make("node:question");
    const providerSessionId = ProviderSessionId.make("session:question");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:question"),
        title: "Questions",
        modelSelection,
      }),
    );
    yield* store.apply({
      id: EventId.make("session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: providerSessionId,
        driver: adapter.driver,
        providerInstanceId: modelSelection.instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* store.apply(
      events.runtimeRequestUpdated({
        id: "request",
        threadId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId },
          createdAt: now,
          resolvedAt: null,
        },
      }),
    );
    const question = { id: "post", header: "Publish", question: "Post it?", options: [] };
    yield* store.apply(
      events.turnItemUpdated({
        id: "item",
        occurredAt: now,
        payload: turnItemFixture({
          id: TurnItemId.make("item"),
          threadId,
          nodeId,
          runId: null,
          ordinal: 1,
          status: "waiting",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId,
          questions: [question, { ...question, id: "tags", multiSelect: true, required: false }],
        }),
      }),
    );
    const response = { type: "runtime-request.respond", threadId, requestId } as const;
    for (const [index, answers] of [
      undefined,
      {},
      { typo: "Post" },
      { post: "Post", typo: "Other" },
      { post: " " },
      { post: [] },
      { post: ["Post", ""] },
    ].entries()) {
      const commandId = CommandId.make(`bad:${index}`);
      const failure = yield* orchestrator
        .dispatch({ ...response, commandId, answers })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "OrchestratorDispatchError", reason: "invalid" });
      expect(yield* outbox.listByCommandId(commandId)).toEqual([]);
      expect((yield* store.getRuntimeRequest(threadId, requestId))?.status).toBe("pending");
    }
    const answers = { post: "Post", tags: [] };
    yield* orchestrator.dispatch({ ...response, commandId: CommandId.make("valid"), answers });
    expect(yield* store.getRuntimeRequest(threadId, requestId)).toMatchObject({
      status: "resolved",
      answers,
    });
  }).pipe(Effect.provide(replayHarnessLayer("questions", [adapter]))),
);
