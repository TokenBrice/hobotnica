import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  OrchestratorCommandPreviouslyRejectedError,
  reject,
} from "../../../orchestration-v2/orchestrator/errors.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { turnItemFixture } from "../../../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { HandlersLayer } from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { layer } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:test");
const shell = liveThreadShell(threadId);
const requestId = RuntimeRequestId.make("question");
const question = { id: "post", header: "Publish", question: "Post it?", options: [] };
const questions = [question, { ...question, id: "tags", required: false, multiSelect: true }];
const nodeId = NodeId.make("node:test");
const projection = {
  ...idleThreadProjection(shell),
  runtimeRequests: [
    {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: {
        type: "live" as const,
        providerSessionId: ProviderSessionId.make("test"),
      },
      createdAt: shell.createdAt,
      resolvedAt: null,
    },
  ],
  turnItems: [
    turnItemFixture({
      type: "user_input_request",
      id: TurnItemId.make("item"),
      threadId,
      nodeId,
      runId: null,
      startedAt: shell.createdAt,
      updatedAt: shell.updatedAt,
      completedAt: null,
      status: "waiting",
      ordinal: 1,
      requestId,
      questions,
    }),
  ],
};

const harness = Effect.gen(function* () {
  const reads: unknown[] = [];
  const dispatched: unknown[] = [];
  let empty = false;
  const submissions: string[] = [];
  const threads = Layer.mock(ThreadManagementService)({
    submitRunOutput: ({ commandId }) => {
      const replay = submissions.includes(commandId);
      submissions.push(commandId);
      if (commandId !== submissions[0]) {
        const detail = "This run already accepted a different result.";
        const commandType = "run.output.submit";
        return Effect.fail(
          replay
            ? new OrchestratorCommandPreviouslyRejectedError({ commandId, commandType, detail })
            : reject({ commandId, type: commandType }, "invalid", detail),
        );
      }
      return Effect.succeed({ runId: shell.activeRunId! });
    },
    getThreadShell: () => Effect.succeed(shell),
    getRuntimeResponseContext: (target) => {
      reads.push(target);
      return Effect.succeed({
        request: projection.runtimeRequests[0],
        item: projection.turnItems[0],
        node: undefined,
        session: undefined,
      });
    },
    getProjectThreadRecords: (_target, fields, filter) => {
      reads.push({ fields, filter });
      return Effect.succeed(empty ? idleThreadProjection(shell) : projection);
    },
    dispatch: (command) => {
      dispatched.push(command);
      return Effect.succeed({ sequence: 1, storedEvents: [] });
    },
  });
  const toolkit = yield* ThreadToolkit.pipe(Effect.provide(HandlersLayer.layer(layer)));
  const invoke = (
    name: "hobotnica_pending_request" | "hobotnica_submit_output",
    params: Schema.Json,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((results) => results.at(-1)!.result),
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        requestNamespace: "test",
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 0,
        client: undefined,
        thread: {
          threadId,
          providerSessionId: "test",
          providerInstanceId: shell.providerInstanceId,
        },
      }),
      Effect.provide(Layer.merge(threads, NodeCrypto.layer)),
    );
  const call = (params: Schema.Json) => invoke("hobotnica_pending_request", params);
  const submit = (json: string) => invoke("hobotnica_submit_output", { json });
  return {
    reads,
    dispatched,
    call,
    submit,
    submissions,
    clear: () => {
      empty = true;
    },
  };
});

it.effect("limits card reads to requested or pending IDs and skips an empty list", () =>
  Effect.gen(function* () {
    const { reads, call, clear } = yield* harness;
    expect(yield* call({ action: "list", includeQuestions: true })).toEqual({
      requestIds: [requestId],
      requests: [{ requestId, questions }],
    });
    expect(reads).toMatchObject([
      { fields: ["runtimeRequests"], filter: { runtimeRequestStatuses: ["pending"] } },
      { fields: ["turnItems"], filter: { turnItemRequestIds: [requestId] } },
    ]);
    reads.length = 0;
    expect(yield* call({ action: "read", requestId })).toEqual({ requestId, questions });
    expect(reads).toEqual([
      { fields: [], filter: { turnItemTypes: ["user_input_request"] } },
      { projectId: shell.projectId, threadId, requestId },
    ]);
    clear();
    reads.length = 0;
    expect(yield* call({ action: "list", includeQuestions: true })).toEqual({
      requestIds: [],
      requests: [],
    });
    expect(reads).toMatchObject([{ fields: ["runtimeRequests"] }]);
  }),
);

it.effect("checks the question IDs and required answers before dispatch", () =>
  Effect.gen(function* () {
    const { dispatched, call } = yield* harness;
    const respond = (answers: Schema.Json) => call({ action: "respond", requestId, answers });
    for (const answers of [
      { typo: "Post" },
      { post: "Post", typo: "invalid" },
      { tags: [] },
      { post: "  " },
    ]) {
      expect(yield* respond(answers)).toMatchObject({ code: "invalid_request" });
    }
    expect(dispatched).toEqual([]);
    expect(yield* respond({ post: { answers: ["Post"] }, tags: [] })).toEqual({ sequence: 1 });
    expect(dispatched).toMatchObject([{ answers: { post: ["Post"], tags: [] } }]);
  }),
);

it.effect(
  "reuses the output receipt for equivalent JSON but sends changed values for a decision",
  () =>
    Effect.gen(function* () {
      const { submit, submissions } = yield* harness;
      yield* submit('{"a":1, "b":[2,3]}');
      yield* submit('{"b":[2,3],"a":1}');
      const refusal = {
        code: "invalid_request",
        message: "This run already accepted a different result.",
      };
      expect(yield* submit('{"b":[3,2],"a":1}')).toMatchObject(refusal);
      expect(yield* submit('{"b":[3,2],"a":1}')).toMatchObject(refusal);
      expect(submissions).toHaveLength(4);
      expect(submissions[0]).toEqual(submissions[1]);
      expect(submissions[0]).not.toEqual(submissions[2]);
    }),
);
