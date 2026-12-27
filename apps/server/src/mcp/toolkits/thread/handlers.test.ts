import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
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
import {
  idleThreadProjection,
  liveThreadShell,
  waveFixture,
  waveFixtureReads,
} from "../../McpToolAccess.testkit.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import { layer, normalizeAnswerKeys } from "./handlers.ts";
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
    expect(yield* respond({ '"post"': "Quoted" })).toEqual({ sequence: 1 });
    expect(dispatched.at(-1)).toMatchObject({ answers: { post: "Quoted" } });
  }),
);

it("unquotes an answer key only when it alone names a question", () => {
  const sentence = 'Should I update "fs_backend.py"?';
  for (const [answers, ids, expected] of [
    [{ '"0"': "Allow" }, ["0"], { "0": "Allow" }],
    [{ [JSON.stringify(sentence)]: "Yes" }, [sentence], { [sentence]: "Yes" }],
    [{ [`"${sentence}"`]: "Yes" }, [sentence], { [sentence]: "Yes" }],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toEqual(expected);
  }
  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set<string>(ids))).toEqual(answers);
  }
});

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

it.effect("reads a queued message past the page limit through textOffset", () =>
  Effect.gen(function* () {
    // Astral characters count once, so no page splits one.
    const text = `${"a".repeat(15_999)}🦑${"b".repeat(16_500)}`;
    const queuedRunId = RunId.make("run:queued");
    const messageId = MessageId.make("message:queued");
    const toolkit = yield* ThreadToolkit.pipe(Effect.provide(HandlersLayer.layer(layer)));
    const read = (textOffset?: number) =>
      toolkit
        .handle("hobotnica_queue", {
          action: "read",
          queuedRunId,
          ...(textOffset === undefined ? {} : { textOffset }),
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map(
            (results) =>
              results.at(-1)!.result as {
                readonly text: string;
                readonly truncated: boolean;
                readonly nextTextOffset?: number;
              },
          ),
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
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService)({
                getThreadShell: () => Effect.succeed(shell),
                getProjectThreadRecords: () =>
                  Effect.succeed({
                    ...idleThreadProjection(shell),
                    runs: [{ id: queuedRunId, status: "queued", userMessageId: messageId }],
                  } as never),
                getMessagesById: () =>
                  Effect.succeed(
                    new Map([[messageId, { id: messageId, text, attachments: [] }]]) as never,
                  ),
              }),
              NodeCrypto.layer,
            ),
          ),
        );
    const first = yield* read();
    expect(first).toMatchObject({ truncated: true, nextTextOffset: 16_000 });
    const second = yield* read(first.nextTextOffset);
    expect(second).toMatchObject({ truncated: true, nextTextOffset: 32_000 });
    const last = yield* read(second.nextTextOffset);
    expect(last.truncated).toBe(false);
    expect(last).not.toHaveProperty("nextTextOffset");
    expect(first.text + second.text + last.text).toBe(text);
  }),
);

it.effect("a wave seat cannot use, read or search its sibling seats", () =>
  Effect.gen(function* () {
    const dispatched: unknown[] = [];
    const searches: Array<Parameters<ThreadSearch.ThreadSearch["Service"]["searchThreads"]>[0]> =
      [];
    const toolkit = yield* ThreadToolkit.pipe(Effect.provide(HandlersLayer.layer(layer)));
    const services = Layer.mergeAll(
      Layer.mock(ThreadManagementService)({
        ...waveFixtureReads,
        getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(waveFixture.dispatcher)),
        dispatch: (command) => {
          dispatched.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      }),
      Layer.mock(ThreadSearch.ThreadSearch)({
        searchThreads: (input) => {
          searches.push(input);
          return Effect.succeed({ matches: [] });
        },
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      NodeCrypto.layer,
    );
    const invoke = (
      name: keyof typeof ThreadToolkit.tools,
      params: Schema.Json,
      caller: ThreadId = waveFixture.caller.id,
    ) =>
      toolkit.handle(name, params as never).pipe(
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
            threadId: caller,
            providerSessionId: "test",
            providerInstanceId: shell.providerInstanceId,
          },
        }),
        Effect.provide(services),
      );
    const queuedRunId = "run:queued";
    const calls = [
      ["hobotnica_pending_request", { action: "list" }],
      ["hobotnica_pending_request", { action: "read", requestId }],
      ["hobotnica_pending_request", { action: "respond", requestId, answers: { post: "Yes" } }],
      ["hobotnica_queue", { action: "list" }],
      ["hobotnica_queue", { action: "read", queuedRunId }],
      ["hobotnica_queue", { action: "edit", queuedRunId, text: "Mine" }],
      ["hobotnica_queue", { action: "cancel", queuedRunId }],
      ["hobotnica_thread_configure", {}],
      ["hobotnica_thread_configure", { modelSelection: { instanceId: "codex", model: "gpt-5" } }],
      ["hobotnica_thread_transfer", { action: "status" }],
      ["hobotnica_thread_transfer", { action: "fork" }],
      ["hobotnica_thread_organize", { action: "settle" }],
    ] as const;
    for (const [name, params] of calls) {
      const missing = yield* invoke(name, { ...params, threadId: "missing" });
      expect(missing, name).toMatchObject({ code: "thread_not_found" });
      for (const hidden of [waveFixture.sibling.id, waveFixture.siblingFork.id]) {
        expect(yield* invoke(name, { ...params, threadId: hidden }), name).toEqual(missing);
      }
    }
    expect(dispatched).toEqual([]);

    yield* invoke("hobotnica_thread_search", { query: "secret" });
    yield* invoke("hobotnica_thread_search", { query: "secret", scope: "messages" });
    const hidden = {
      threadIds: [waveFixture.sibling.id],
      messagePrefixes: [`message:${waveFixture.waveId}:`],
    };
    expect(searches).toMatchObject([{ hidden }, { hidden }]);
    yield* invoke("hobotnica_thread_search", { query: "secret" }, waveFixture.dispatcher.id);
    expect(searches.at(-1)).not.toHaveProperty("hidden");
  }),
);
