import { makeAcpSnapshotOracle } from "../testkit/acpSnapshotOracle.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import { deriveBlockedOnThreadWait } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  AcpProviderCapabilitiesV2,
  acpScopedNativeId,
  makeAcpAdapterV2,
} from "@hobotnica/provider-acp/server/adapter";
import {
  makeTurnInput,
  useBundledAcpAgents,
  layerTest,
  bundledMockAgentPath,
  ACP_TEST_DRIVER,
  makeMockRuntime,
  rawProtocolMethod,
  rawProtocolRequestParam,
} from "./AcpAdapterV2.testkit.ts";

describe("AcpAdapterV2", () => {
  useBundledAcpAgents();

  it.live("keeps a completed tool's status when its linked ACP terminal streams output", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-terminal-linked-tool");
      const threadId = ThreadId.make("thread-acp-terminal-linked-tool");
      let notify: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
      >[0];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  notify = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    notify({ sessionId: "mock-session-1", update });
                  yield* send({ sessionUpdate: "state_update", state: "running" });
                  yield* send({
                    sessionUpdate: "terminal_update",
                    terminalId: "term",
                    command: "npm run dev",
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "linked",
                    kind: "execute",
                    title: "Start dev server",
                    status: "completed",
                    content: [{ type: "terminal", terminalId: "term" }],
                  });
                  yield* send({
                    sessionUpdate: "terminal_output_chunk",
                    terminalId: "term",
                    data: Buffer.from("still running").toString("base64"),
                  });
                  yield* send({
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-terminal-linked-tool"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      const items = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === "linked"
          ? [event.turnItem]
          : [],
      );
      const last = items.at(-1);
      assert.equal(last?.type === "command_execution" ? last.output : null, "still running");
      assert.deepEqual(
        items.map((item) => item.status),
        items.map(() => "completed"),
        "terminal output must not reopen a tool the agent completed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #21499 turns blocked only on T3 thread waits must show as waiting
  it.effect.each(["agent_message_chunk"] as const)(
    "keeps named ACP %s open while deriving thread wait execution state",
    (sessionUpdate) =>
      Effect.gen(function* () {
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let handler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("acp-named-stream-wait");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (next) =>
                  Effect.sync(() => {
                    handler = next;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
                prompt: () =>
                  Effect.gen(function* () {
                    assert.isDefined(handler);
                    const updates = [
                      {
                        sessionUpdate,
                        messageId: "named-stream",
                        content: { type: "text", text: "Waiting for the child result" },
                      },
                      {
                        sessionUpdate: "tool_call",
                        toolCallId: "wait",
                        title: "Wait for the child",
                        status: "in_progress",
                        rawInput: {
                          server: "hobotnica",
                          tool: "hobotnica_thread_wait",
                          arguments: { threadId: "child" },
                        },
                        _meta: { is_mcp_tool_call: true },
                      },
                      {
                        sessionUpdate: "tool_call",
                        toolCallId: "command",
                        kind: "execute",
                        title: "Run command",
                        status: "in_progress",
                        rawInput: { command: "pwd" },
                      },
                      {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "command",
                        status: "completed",
                      },
                      {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "wait",
                        status: "completed",
                      },
                    ] satisfies Array<EffectAcpSchema.SessionUpdate>;
                    for (const update of updates)
                      yield* handler!({ sessionId: "mock-session-1", update });
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
        });
        const threadId = ThreadId.make("thread-acp-named-stream-wait");
        const modelSelection = { instanceId, model: "default" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-acp-named-stream-wait"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const input = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        });
        yield* runtime.startTurn(input);
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const retained = new Map<string, OrchestrationV2TurnItem>();
        const states: Array<boolean> = [];
        for (const event of events) {
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          retained.set(item.id, item);
          if (item.type !== "dynamic_tool" && item.type !== "command_execution") continue;
          const streams = [...retained.values()].filter(
            (entry) => entry.type === "assistant_message" || entry.type === "reasoning",
          );
          assert.deepEqual(
            streams.map((entry) => [entry.type, entry.status]),
            [
              [
                sessionUpdate === "agent_message_chunk" ? "assistant_message" : "reasoning",
                "running",
              ],
            ],
          );
          states.push(
            deriveBlockedOnThreadWait({
              activeRun: { id: input.runId, status: "running" },
              turnItems: [...retained.values()],
            }),
          );
        }
        assert.deepEqual(states, [true, false, true, false]);
      }).pipe(Effect.provide(layerTest)),
  );

  const textChunk = (
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
    messageId: string | undefined,
    text: string,
  ) => ({
    sessionUpdate,
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text" as const, text },
  });

  const answer = (messageId: string | undefined, text: string) =>
    textChunk("agent_message_chunk", messageId, text);

  const thought = (messageId: string | undefined, text: string) =>
    textChunk("agent_thought_chunk", messageId, text);

  const agentMessage = (messageId: string, text: string) => ({
    sessionUpdate: "agent_message" as const,
    messageId,
    content: [{ type: "text" as const, text }],
  });

  type ScriptedTextStep = EffectAcpSchema.SessionUpdate | { readonly advance: Duration.Input };

  const runScriptedTextTurn = Effect.fnUntraced(function* (steps: ReadonlyArray<ScriptedTextStep>) {
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let handler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    const instanceId = ProviderInstanceId.make("acp-named-text-resume");
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* bundledMockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (next) =>
              Effect.sync(() => {
                handler = next;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
            prompt: () =>
              Effect.gen(function* () {
                assert.isDefined(handler);
                for (const step of steps) {
                  if ("advance" in step) yield* TestClock.adjust(step.advance);
                  else yield* handler!({ sessionId: "mock-session-1", update: step });
                }
                return { stopReason: "end_turn" as const };
              }),
          }),
        }),
      },
    });
    const threadId = ThreadId.make("thread-acp-named-text-resume");
    const modelSelection = { instanceId, model: "default" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-acp-named-text-resume"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
      }),
    );
    return yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
  });

  it.effect.each([
    {
      label: "a thought with its own id interrupts a named assistant message",
      steps: [
        answer("answer", "First. "),
        { advance: "1 second" },
        thought("thought", "Thinking"),
        answer("answer", "Second."),
      ],
      expected: [
        ["assistant_message", "First. Second."],
        ["reasoning", "Thinking"],
      ],
    },
    {
      label: "named assistant messages interleave",
      steps: [answer("a", "A1 "), answer("b", "B1"), answer("a", "A2")],
      expected: [
        ["assistant_message", "A1 A2"],
        ["assistant_message", "B1"],
      ],
    },
    {
      label: "a resumed message continues from authoritative text",
      steps: [
        answer("answer", "stale"),
        thought("thought", "Thinking"),
        agentMessage("answer", "fresh "),
        thought("thought", " more"),
        answer("answer", "tail"),
      ],
      expected: [
        ["assistant_message", "fresh tail"],
        ["reasoning", "Thinking more"],
      ],
    },
    {
      label: "opaque ids differ only in surrounding whitespace",
      steps: [answer("answer", "A"), answer(" answer ", "B")],
      expected: [
        ["assistant_message", "A"],
        ["assistant_message", "B"],
      ],
    },
    {
      label: "a chunk continues a full update with the same whitespace-padded id",
      steps: [agentMessage(" answer ", "A"), answer(" answer ", "B")],
      expected: [["assistant_message", "AB"]],
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly steps: ReadonlyArray<ScriptedTextStep>;
    readonly expected: ReadonlyArray<readonly [string, string]>;
  }>)("resumes ACP text segments when $label", ({ steps, expected }) =>
    Effect.gen(function* () {
      const events = yield* runScriptedTextTurn(steps);
      const history = new Map<string, Array<OrchestrationV2TurnItem>>();
      for (const event of events) {
        if (event.type !== "turn_item.updated") continue;
        const item = event.turnItem;
        if (item.nativeItemRef?.nativeId?.includes(":turn:") !== true) continue;
        history.set(item.id, [...(history.get(item.id) ?? []), item]);
      }
      const texts = [...history.values()].flatMap((snapshots) => {
        const last = snapshots.at(-1);
        return last !== undefined && "text" in last ? [[last.type, last.text]] : [];
      });
      assert.deepEqual(texts, expected);
      for (const snapshots of history.values()) {
        assert.equal(new Set(snapshots.map((item) => item.ordinal)).size, 1);
        assert.equal(new Set(snapshots.map((item) => DateTime.formatIso(item.startedAt!))).size, 1);
        assert.equal(snapshots.at(-1)?.status, "completed");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ignores a text flush scheduled before an ACP segment resumed", () =>
    Effect.gen(function* () {
      const events = yield* runScriptedTextTurn([
        answer("answer", "A"),
        answer("answer", "B"),
        thought("thought", "Thinking"),
        { advance: "30 millis" },
        answer("answer", "C"),
        answer("answer", "D"),
        { advance: "20 millis" },
        answer("answer", "E"),
        { advance: "30 millis" },
      ]);
      const snapshots = events.flatMap((event) =>
        event.type === "message.updated" && event.message.role === "assistant"
          ? [[event.message.text, event.message.streaming]]
          : [],
      );
      assert.deepEqual(snapshots, [
        ["A", true],
        ["AB", false],
        ["ABC", true],
        ["ABCDE", true],
        ["ABCDE", false],
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("replaces and removes identified ACP plans across turns", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-cross-turn-plans");
      const threadId = ThreadId.make("acp-cross-turn-plans");
      let notify:
        | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
        | undefined;
      let ordinal = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  notify = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  ordinal++;
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    notify!({ sessionId: "mock-session-1", update });
                  const plan = (id: string, text: string) =>
                    send({
                      sessionUpdate: "plan_update",
                      plan: {
                        type: "items",
                        planId: id,
                        entries: [{ content: text, priority: "medium", status: "pending" }],
                      },
                    });
                  yield* send({ sessionUpdate: "state_update", state: "running" });
                  if (ordinal === 1) {
                    yield* plan("control", "First");
                    yield* plan("control", "Replacement");
                    yield* send({ sessionUpdate: "plan_removed", planId: "control" });
                    yield* plan("later-remove", "Remove on next turn");
                    yield* plan("later-replace", "Old contents");
                  } else {
                    yield* send({ sessionUpdate: "plan_removed", planId: "later-remove" });
                    yield* plan("later-replace", "New contents");
                  }
                  yield* send({
                    sessionUpdate: "plan",
                    entries: [{ content: "Anonymous plan", priority: "medium", status: "pending" }],
                  });
                  yield* send({
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("acp-cross-turn-plans"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const run = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          );
          return Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          ).flatMap((event) => (event.type === "plan.updated" ? [event.plan] : []));
        });
      const first = yield* run(1);
      assert.equal(first.length, 6);
      assert.equal(first[0]!.id, first[1]!.id);
      assert.equal(first[1]!.id, first[2]!.id);
      assert.equal(first[1]!.kind, "todo_list");
      assert.deepEqual(first[1]!.kind === "todo_list" ? first[1]!.steps.map((s) => s.text) : [], [
        "Replacement",
      ]);
      assert.equal(first[2]!.status, "superseded");
      const second = yield* run(2);
      assert.equal(second.length, 3);
      assert.notEqual(first[5]!.id, second[2]!.id);
      const removed = second.find((p) => p.id === first[3]!.id && p.status === "superseded");
      const replacement = second.find(
        (p) => p.kind === "todo_list" && p.steps.some((s) => s.text === "New contents"),
      );
      assert.isDefined(
        removed,
        "plan_removed on a later turn must supersede the existing session plan",
      );
      assert.equal(removed?.runId, first[3]!.runId);
      assert.equal(replacement?.runId, first[4]!.runId);
      assert.equal(removed?.nodeId, first[3]!.nodeId);
      assert.equal(replacement?.nodeId, first[4]!.nodeId);
      assert.equal(
        replacement?.id,
        first[4]!.id,
        "the same session plan must be replaced, not duplicated",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("starts a new replay message after ACP v2 plan boundaries", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-plan-replay-boundary");
      const oracle = makeAcpSnapshotOracle();
      const adapter = yield* makeAcpAdapterV2({
        testHooks: { onSnapshotState: oracle.onSnapshotState },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-plan-replay-boundary");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-plan-replay-boundary"),
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(sessionUpdateHandler);

      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "before plan" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "plan-1",
            entries: [{ content: "Continue", priority: "medium", status: "in_progress" }],
          },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "after plan" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "weighing it" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_thought",
          messageId: "whole-thought",
          content: [{ type: "text", text: "settled on it" }],
        },
      });

      const snapshot = yield* oracle.read;
      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["before plan", "after plan", "weighing it", "settled on it"],
      );
      assert.deepEqual(
        snapshot.reasoningMessageIds,
        snapshot.messages.slice(2).map((message) => message.id),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replays history in order, with stable earlier snapshots", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-replay-order");
      const oracle = makeAcpSnapshotOracle();
      const adapter = yield* makeAcpAdapterV2({
        testHooks: { onSnapshotState: oracle.onSnapshotState },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-replay-order");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-replay-order"),
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(sessionUpdateHandler);
      const replay = (
        sessionUpdate: "user_message_chunk" | "agent_message_chunk",
        messageId: string,
        text: string,
      ) =>
        sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate, messageId, content: { type: "text", text } },
        });

      yield* replay("user_message_chunk", "u1", "<monitor-event> is ");
      yield* replay("user_message_chunk", "u1", "XML");
      yield* replay("agent_message_chunk", "a1", "hi");
      yield* replay("user_message_chunk", "u2", "next");
      yield* replay("agent_message_chunk", "a1", " ");
      yield* replay("agent_message_chunk", "a1", "there");
      yield* replay("agent_message_chunk", "a3", "\t");
      yield* replay("agent_message_chunk", "a3", "code with <monitor-event>");
      yield* replay("agent_message_chunk", "a4", "\n\n");
      yield* replay("user_message_chunk", "u3", "Why did Monitor 0123abcd ended appear?");
      // Grok's injected monitor wakes replay as user chunks and stay out of history.
      yield* replay(
        "user_message_chunk",
        "u4",
        '\n<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">\nline\n</monitor-event>',
      );
      yield* replay(
        "user_message_chunk",
        "u5",
        'Monitor "019f44a5-87d1-7640-8e35-6a4667ffc873" ended: exit 0',
      );
      const first = yield* oracle.read;
      yield* replay("agent_message_chunk", "a2", "done");
      yield* replay("user_message_chunk", "u2", "\n");
      yield* replay("user_message_chunk", "u2", "\tone");
      yield* sessionUpdateHandler({
        sessionId: "mock-child-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Child private work" },
        },
      });
      const second = yield* oracle.read;

      const texts = (snapshot: typeof first) =>
        snapshot.messages.map((message) => `${message.role}:${message.text}`);
      assert.deepEqual(texts(first), [
        "user:<monitor-event> is XML",
        "assistant:hi there",
        "user:next",
        "assistant:\tcode with <monitor-event>",
        "user:Why did Monitor 0123abcd ended appear?",
      ]);
      assert.deepEqual(texts(second), [
        "user:<monitor-event> is XML",
        "assistant:hi there",
        "user:next\n\tone",
        "assistant:\tcode with <monitor-event>",
        "user:Why did Monitor 0123abcd ended appear?",
        "assistant:done",
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("advertises ACP session notices and shows them as system notices", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-notice");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: { T3_ACP_EMIT_NOTICE: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-notice");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-notice"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
      );
      const items = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : []));

      const initialize = Array.from(yield* Queue.takeAll(protocolEvents)).find(
        (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "initialize",
      );
      assert.deepEqual(
        initialize === undefined
          ? undefined
          : Reflect.get(
              Object(rawProtocolRequestParam(initialize, "clientCapabilities")),
              "session",
            ),
        { notices: {}, compaction: {} },
      );
      const title =
        "skill discovery warning: candidate was skipped because its metadata is invalid";
      assert.deepEqual(
        items.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
        [title],
      );
      const replies = new Map(
        items.flatMap((item) => (item.type === "assistant_message" ? [[item.id, item.text]] : [])),
      );
      assert.deepEqual(
        [...replies.values()],
        ["before the notice, after the notice"],
        "a notice neither joins the reply nor splits it",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects ACP v2 fidelity updates into first-class orchestration items", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-fidelity");
      const oracle = makeAcpSnapshotOracle();
      const adapter = yield* makeAcpAdapterV2({
        testHooks: { onSnapshotState: oracle.onSnapshotState },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_V2_FIDELITY: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-fidelity");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-fidelity"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const plans = events.flatMap((event) => (event.type === "plan.updated" ? [event.plan] : []));
      const planA = plans.filter((plan) => plan.kind === "proposed_plan");
      const planB = plans.find((plan) => plan.kind === "todo_list");
      assert.equal(planA.length, 2);
      assert.equal(planA[0]?.id, planA[1]?.id);
      assert.equal(planA[1]?.status, "superseded");
      assert.isDefined(planB);
      assert.notEqual(planA[0]?.id, planB?.id);
      const planC = plans.find(
        (plan) =>
          plan.kind === "todo_list" && plan.steps.some((step) => step.text === "Write the fix"),
      );
      assert.ok(planC?.kind === "todo_list");
      assert.deepEqual(
        planC.steps.map((step) => ({ id: step.id, text: step.text, status: step.status })),
        [
          { id: "acp-step-1", text: "Write the fix", status: "completed" },
          { id: "acp-step-2", text: "Try another approach", status: "skipped" },
          { id: "acp-step-3", text: "Add a test", status: "completed" },
        ],
      );
      assert.equal(planC.status, "completed");

      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      assert.isFalse(
        items.some((item) => item.type === "user_message" && item.text === "stale user text"),
        "the active ACP prompt echo must not create a second user message",
      );
      assert.isTrue(items.some((item) => item.type === "user_message" && item.text.length === 0));
      assert.equal(
        items.filter((item) => item.type === "assistant_message").at(-1)?.text,
        "authoritative answer",
      );
      assert.isTrue(
        items.some((item) => item.type === "reasoning" && item.text === "final thought"),
      );
      assert.deepInclude(
        items.flatMap((item) =>
          item.type === "command_execution" ? [{ input: item.input, output: item.output }] : [],
        ),
        { input: "printf proof", output: "proof" },
      );
      assert.deepInclude(
        items.flatMap((item) =>
          item.type === "command_execution" ? [{ input: item.input, output: item.output }] : [],
        ),
        { input: "cat probe.txt", output: "after\n" },
      );
      assert.isTrue(
        items.some((item) => item.title === "Action required" && item.status === "waiting"),
      );
      assert.isTrue(
        items.some(
          (item) =>
            item.type === "file_change" &&
            item.changes?.[0]?.operation === "move" &&
            item.changes[0]?.oldPath === "/workspace/old.ts",
        ),
      );
      const readItem = (nativeId: string) => {
        const item = items.findLast(
          (candidate) =>
            candidate.type === "dynamic_tool" &&
            candidate.toolName === "Read" &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "dynamic_tool"
          ? { title: item.title, input: item.input, viewedImagePath: item.viewedImagePath }
          : null;
      };
      assert.deepEqual(readItem("structured-read"), {
        title: "Read src/env.ts",
        input: { path: "src/env.ts" },
        viewedImagePath: undefined,
      });
      assert.deepEqual(readItem("structured-image-read"), {
        title: "Read /workspace/mockup.png",
        input: { file_path: "/workspace/mockup.png", start_line: 0, end_line: 799 },
        viewedImagePath: "/workspace/mockup.png",
      });
      const search = items.find((item) => item.type === "file_search");
      assert.deepEqual(
        search?.type === "file_search" ? { title: search.title, pattern: search.pattern } : null,
        { title: "Searched TODO in web", pattern: "TODO" },
      );
      const fileSearch = (nativeId: string) => {
        const item = items.find(
          (candidate) =>
            candidate.type === "file_search" &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "file_search"
          ? { pattern: item.pattern, results: item.results }
          : null;
      };
      assert.deepEqual(fileSearch("structured-search-explicit-location"), {
        pattern: "README.md",
        results: [{ fileName: "README.md", preview: "# Title" }],
      });
      assert.deepEqual(fileSearch("structured-search-query-only"), {
        pattern: "TODO",
        results: [{ fileName: "TODO", preview: "src/a.ts: TODO" }],
      });
      assert.deepEqual(fileSearch("structured-search-grep-output"), {
        pattern: "needle",
        results: [
          { fileName: "src/a.ts", line: 3, preview: "const needle = 1;" },
          { fileName: "src/b.ts", line: 9, preview: "needle();" },
        ],
      });
      assert.deepEqual(fileSearch("structured-search-query-no-output"), {
        pattern: "FIXME",
        results: undefined,
      });
      const webItem = (nativeId: string, status: string) => {
        const item = items.findLast(
          (candidate) =>
            candidate.type === "web_search" &&
            candidate.status === status &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "web_search"
          ? { title: item.title, patterns: item.patterns, results: item.results }
          : null;
      };
      assert.deepEqual(webItem("grok-x-search", "running"), {
        title: "X search",
        patterns: undefined,
        results: undefined,
      });
      assert.deepEqual(webItem("grok-x-search", "completed"), {
        title: "X search: conversation_id:42",
        patterns: ["conversation_id:42"],
        results: undefined,
      });
      assert.deepEqual(webItem("grok-web-search", "completed"), {
        title: "Web search: hobotnica",
        patterns: ["hobotnica"],
        results: [
          { url: "https://example.com/hobotnica" },
          { url: "https://example.com/hobotnica/docs" },
        ],
      });
      assert.deepEqual(webItem("antigravity-web-search", "completed"), {
        title: "Web search: top story on Hacker News today",
        patterns: ["top story on Hacker News today"],
        results: [
          {
            url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGYNzfz",
          },
        ],
      });
      assert.deepEqual(webItem("antigravity-run-search-web", "completed"), {
        title: "Web search: top story on Hacker News today",
        patterns: ["top story on Hacker News today"],
        results: undefined,
      });
      assert.deepEqual(webItem("antigravity-web-search-streamed", "completed"), {
        title: "Web search: streamed citations",
        patterns: ["streamed citations"],
        results: [{ url: "https://example.com/streamed_(detail)" }],
      });
      assert.deepEqual(webItem("grok-web-fetch", "completed")?.results, [
        { url: "https://example.com/hobotnica", snippet: "Hobotnica page" },
      ]);
      const completedCompaction = items.find(
        (item) =>
          item.type === "compaction" &&
          item.status === "completed" &&
          item.summary === "Retained decisions.",
      );
      assert.isDefined(completedCompaction);
      assert.notProperty(completedCompaction!, "afterTokenCount");

      assert.isDefined(sessionUpdateHandler);
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message",
          messageId: "late-authoritative-message",
          content: [{ type: "text", text: "late authoritative text" }],
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message",
          messageId: "late-authoritative-message",
        },
      });
      const afterOmittedPatch = yield* oracle.read;
      assert.isTrue(
        afterOmittedPatch.messages.some((message) => message.text === "late authoritative text"),
        "omitted late message content must preserve the authoritative text",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects only the tail of long ACP terminal output", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-long-terminal");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TERMINAL_OUTPUT_BYTES: String(1024 * 1024) },
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const threadId = ThreadId.make("thread-acp-long-terminal");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-long-terminal"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
      );
      const outputs = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
          ? [event.turnItem.output ?? ""]
          : [],
      );
      const fullOutput = Array.from(
        { length: (1024 * 1024) / 64 },
        (_, index) => `${String(index + 1).padStart(8, "0")} ${"x".repeat(54)}\n`,
      ).join("");

      assert.isAtLeast(outputs.length, 2);
      assert.isAtMost(Math.max(...outputs.map((output) => output.length)), 320 * 1024);
      assert.equal(outputs.at(-1), fullOutput.slice(-320 * 1024));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("terminalizes an empty successful foreground Bash tool when the turn completes", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? { T3_ACP_EMIT_EMPTY_SUCCESSFUL_BASH_THEN_HANG: "1" } : {},
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            protocolEvents,
          }),
          normalizeToolCall: (toolCall) =>
            toolCall.status === "completed" ? { ...toolCall, status: "inProgress" } : toolCall,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-successful-bash");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-successful-bash"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );

      const statuses: string[] = [];
      let runningStartedAt: DateTime.Utc | null = null;
      let completedStartedAt: DateTime.Utc | null = null;
      let completedAt: DateTime.Utc | null = null;
      let completedInput: string | null = null;
      let completedOutput: string | null | undefined;
      let completedExitCode: number | null | undefined;
      let runningProjectedExitCode: number | undefined = undefined;
      let terminal = false;
      while (!terminal) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-call-empty-success-1"
        ) {
          statuses.push(event.turnItem.status);
          if (event.turnItem.status === "running") {
            runningStartedAt ??= event.turnItem.startedAt;
            if (event.turnItem.type === "command_execution") {
              runningProjectedExitCode = event.turnItem.exitCode;
            }
          }
          if (event.turnItem.status === "completed") {
            completedStartedAt = event.turnItem.startedAt;
            completedAt = event.turnItem.completedAt;
            if (event.turnItem.type === "command_execution") {
              completedInput = event.turnItem.input;
              completedOutput = event.turnItem.output;
              completedExitCode = event.turnItem.exitCode;
            }
          }
        }
        if (event.type === "turn.terminal") terminal = true;
      }

      assert.deepEqual(statuses, ["running", "running", "completed"]);
      assert.deepEqual(completedStartedAt, runningStartedAt);
      assert.isNotNull(completedAt);
      assert.equal(completedInput, "true");
      assert.equal(completedOutput, undefined);
      assert.equal(
        runningProjectedExitCode,
        undefined,
        "mid-stream exit_code must not project until the tool is terminal",
      );
      assert.equal(completedExitCode, 0);

      yield* Queue.takeAll(protocolEvents);
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: secondProviderTurnId,
        requestRuntimeRestart: true,
      });
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 3 }),
      );
      const loadAfterRestart = yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/resume",
        ),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(loadAfterRestart));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves command_execution input empty when the tool call carries no command", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptStarted = yield* Deferred.make<void>();
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const instanceId = ProviderInstanceId.make("acp-test-empty-command-input");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Deferred.succeed(promptStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(promptGate)),
                ),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-command-input");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-command-input"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      yield* Deferred.await(promptStarted);

      const sessionId = "mock-session-1";
      yield* sessionUpdateHandler!({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-exec-no-cmd",
          title: "Run command",
          kind: "execute",
          status: "in_progress",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler!({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-monitor-no-cmd",
          title: "Monitor",
          kind: "other",
          status: "in_progress",
          rawInput: { variant: "monitor" },
        },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });

      const commandItems: Array<{
        readonly nativeId: string | null | undefined;
        readonly status: string;
        readonly input: string;
      }> = [];
      let terminal = false;
      while (!terminal) {
        const event = yield* Queue.take(events);
        if (event.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
          commandItems.push({
            nativeId: event.turnItem.nativeItemRef?.nativeId,
            status: event.turnItem.status,
            input: event.turnItem.input,
          });
        }
        if (event.type === "turn.terminal") {
          terminal = true;
        }
      }

      assert.deepEqual(commandItems, [
        { nativeId: "call-exec-no-cmd", status: "running", input: "" },
        { nativeId: "call-monitor-no-cmd", status: "running", input: "" },
        { nativeId: "call-exec-no-cmd", status: "completed", input: "" },
        { nativeId: "call-monitor-no-cmd", status: "completed", input: "" },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );
});
