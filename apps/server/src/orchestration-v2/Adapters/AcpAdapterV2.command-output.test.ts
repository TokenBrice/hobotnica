import { assert, describe, it } from "@effect/vitest";
import {
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@hobotnica/contracts";
import {
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@hobotnica/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { acpScopedNativeId } from "@hobotnica/provider-acp/testing";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  ACP_TEST_DRIVER,
  bundledMockAgentPath,
  layerTest,
  makeMockRuntime,
  makeTurnInput,
  openAcpTestSession,
  useBundledAcpAgents,
} from "./AcpAdapterV2.testkit.ts";

type Event = ProviderAdapter.ProviderAdapterV2Event;
type Update = EffectAcpSchema.SessionUpdate;
type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

const ROOT = "mock-session-1";
const CHILD = "worker-session";
const END_TURN = { stopReason: "end_turn" as const };
const TAIL_CHARS = 320 * 1024;

const base64 = (text: string) => Buffer.from(text).toString("base64");
const terminal = (
  terminalId: string,
  fields: Omit<
    Extract<Update, { sessionUpdate: "terminal_update" }>,
    "sessionUpdate" | "terminalId"
  >,
): Update => ({ sessionUpdate: "terminal_update", terminalId, ...fields });
const terminalChunk = (terminalId: string, text: string): Update => ({
  sessionUpdate: "terminal_output_chunk",
  terminalId,
  data: base64(text),
});
const tool = (
  toolCallId: string,
  kind: "execute" | "other",
  fields: Partial<Extract<Update, { sessionUpdate: "tool_call" }>> = {},
): Update => ({
  sessionUpdate: "tool_call",
  toolCallId,
  title: toolCallId,
  kind,
  status: "in_progress",
  ...fields,
});
const toolChunk = (toolCallId: string, text: string): Update => ({
  sessionUpdate: "tool_call_content_chunk",
  toolCallId,
  content: { type: "content", content: { type: "text", text } },
});
const toolStatus = (toolCallId: string, status: "completed" | "failed"): Update => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  status,
});

interface AgentControl {
  readonly emit: (...updates: ReadonlyArray<Update>) => Effect.Effect<void>;
  readonly emitChild: (...updates: ReadonlyArray<Update>) => Effect.Effect<void>;
}

type Delta = Extract<Event, { readonly type: "command_output.delta" }>;

/** What a viewer shows after each delta. How many chunks share a delta depends on the reader. */
const liveTexts = (deltas: ReadonlyArray<Delta>) => {
  let text = "";
  return deltas.map(({ chunk, replace }) => (text = replace === true ? chunk : text + chunk));
};

const openHarness = Effect.fnUntraced(function* (input: {
  readonly onPrompt: (agent: AgentControl, turn: number) => ReturnType<Runtime["prompt"]>;
  readonly cancel?: Effect.Effect<void>;
  readonly flavor?: Partial<AcpAdapterV2Flavor>;
  readonly onFinalizeScheduled?: (delay: Duration.Input) => Effect.Effect<void>;
  /** Runs inside turn finalization, after the turn's tools were closed and flushed. */
  readonly duringFinalize?: (agent: AgentControl) => Effect.Effect<void>;
}) {
  const instanceId = ProviderInstanceId.make("acp-test-command-output");
  const threadId = ThreadId.make("thread-acp-command-output");
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  let prompts = 0;
  let notify: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
  let terminate: AcpAdapterV2RuntimeInput["onTermination"] = () => Effect.void;
  const emitTo =
    (sessionId: string) =>
    (...updates: ReadonlyArray<Update>) =>
      Effect.forEach(updates, (update) => notify({ sessionId, update }), { discard: true }).pipe(
        Effect.orDie,
      );
  const agent: AgentControl = { emit: emitTo(ROOT), emitChild: emitTo(CHILD) };
  const makeRuntime = makeMockRuntime({
    childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
    mockAgentPath: yield* bundledMockAgentPath,
    wrapRuntime: (runtime) => ({
      ...runtime,
      handleSessionUpdate: (handler) =>
        Effect.sync(() => {
          notify = handler;
        }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
      prompt: (_payload, options) =>
        (options?.dispatched === undefined
          ? Effect.void
          : Deferred.succeed(options.dispatched, undefined)
        ).pipe(Effect.andThen(Effect.suspend(() => input.onPrompt(agent, ++prompts)))),
      cancel: input.cancel ?? runtime.cancel,
      terminateProcessGroup: Effect.void,
    }),
  });
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      ...input.flavor,
      makeRuntime: (runtimeInput) => {
        terminate = runtimeInput.onTermination;
        return makeRuntime(runtimeInput);
      },
    },
    ...(input.onFinalizeScheduled === undefined
      ? {}
      : { testHooks: { onDeferredFinalizeScheduled: input.onFinalizeScheduled } }),
  }).pipe(
    Effect.provideService(McpProviderSessions.McpProviderSessions, {
      ...mcpSessions,
      clearToolResults: (id) =>
        (input.duringFinalize?.(agent) ?? Effect.void).pipe(
          Effect.andThen(mcpSessions.clearToolResults(id)),
        ),
    }),
  );
  const queue = yield* Queue.unbounded<Event>();
  const events: Array<Event> = [];
  const opened = yield* openAcpTestSession(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-command-output"),
    events: queue,
  });
  const { runtime, providerThread, runtimePolicy } = opened;
  const startTurn = (ordinal: number) =>
    Effect.gen(function* () {
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal,
        }),
      );
    });
  yield* startTurn(1);
  /** Records events up to the first that matches. */
  const until = Effect.fnUntraced(function* (matches: (event: Event) => boolean) {
    while (true) {
      const event = yield* Queue.take(queue);
      events.push(event);
      if (matches(event)) return;
    }
  });
  return {
    agent,
    events,
    until,
    startTurn,
    awaitTerminal: until((event) => event.type === "turn.terminal"),
    crash: Effect.suspend(() =>
      terminate(new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" })),
    ),
    stop: (options?: { readonly requestRuntimeRestart?: boolean }) =>
      runtime.interruptTurn({
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, `${ROOT}:turn:1`),
        }),
        ...options,
      }),
    terminalStatus: () =>
      events.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])).at(-1),
    items: () =>
      events.flatMap((event): ReadonlyArray<OrchestrationV2TurnItem> =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      ),
    commands: () =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
          ? [event.turnItem]
          : [],
      ),
    deltas: () => events.flatMap((event) => (event.type === "command_output.delta" ? [event] : [])),
  };
});

/** Launches a child from the tool call `worker`; its status is what the call reports. */
const extractWorker: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (toolCall) =>
  toolCall.toolCallId !== "worker"
    ? undefined
    : {
        nativeTaskId: "worker",
        prompt: "Work",
        title: "Worker",
        model: null,
        status:
          toolCall.status === "completed" || toolCall.status === "failed"
            ? toolCall.status
            : "running",
        childSessionId: CHILD,
        result: null,
      };

const providerFailure = new EffectAcpErrors.AcpRequestError({
  code: -32603,
  errorMessage: "provider failed",
});
const processExit = new EffectAcpErrors.AcpTransportError({
  detail: "agent exited",
  cause: "exit",
});

describe("AcpAdapterV2 command output", () => {
  useBundledAcpAgents();

  it.effect.each(["terminal", "content"] as const)(
    "streams every ACP %s chunk and stores only the final command tail",
    (source) =>
      Effect.gen(function* () {
        const chunks = Array.from(
          { length: 256 },
          (_, index) => `${String(index).padStart(4, "0")}${"x".repeat(4091)}\n`,
        );
        const isTerminal = source === "terminal";
        const acp = yield* openHarness({
          onPrompt: ({ emit }) =>
            emit(
              isTerminal
                ? terminal("build", { command: "make" })
                : tool("build", "execute", { rawInput: { command: "make" } }),
              ...chunks.map((chunk) =>
                isTerminal ? terminalChunk("build", chunk) : toolChunk("build", chunk),
              ),
              isTerminal
                ? terminal("build", { exitStatus: { exitCode: 0 } })
                : toolStatus("build", "completed"),
            ).pipe(Effect.as(END_TURN)),
        });
        yield* acp.awaitTerminal;
        const tail = chunks.join("").slice(-TAIL_CHARS);
        assert.deepEqual(
          acp.commands().map((row) => row.status),
          ["running", "completed"],
        );
        assert.equal(acp.commands().at(-1)?.output, tail);
        const frames = acp.deltas();
        assert.isTrue(frames[0]?.replace);
        assert.equal(liveTexts(frames).at(-1)?.slice(-TAIL_CHARS), tail);
        for (const frame of frames) {
          if (frame.snapshot !== undefined) assert.isTrue(frame.snapshot().endsWith(frame.chunk));
        }
        assert.isTrue(frames.every((frame) => frame.itemId === acp.commands()[0]?.id));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores long tool output as it grows and completes it when the turn ends", () =>
    Effect.gen(function* () {
      const chunks = Array.from(
        { length: 256 },
        (_, index) => `${String(index).padStart(4, "0")} ${"x".repeat(1018)}\n`,
      );
      const acp = yield* openHarness({
        onPrompt: ({ emit }) =>
          emit(
            tool("report", "other"),
            ...chunks.map((chunk) => toolChunk("report", chunk)),
            toolStatus("report", "completed"),
            // This tool has ended, but the terminal it started prints until the turn does.
            tool("server", "other", {
              content: [{ type: "terminal", terminalId: "server-terminal" }],
            }),
            toolStatus("server", "completed"),
            ...chunks.map((chunk) => terminalChunk("server-terminal", chunk)),
          ).pipe(Effect.as(END_TURN)),
      });
      yield* acp.awaitTerminal;
      const full = JSON.stringify(chunks.join("")).slice(1, -1);
      for (const nativeId of ["report", "server"]) {
        const rows = acp.items().filter((item) => item.nativeItemRef?.nativeId === nativeId);
        const last = rows.at(-1);
        assert.isBelow(rows.length, 60, nativeId);
        assert.equal(last?.type, "dynamic_tool", nativeId);
        assert.equal(last?.status, "completed", nativeId);
        assert.isTrue(JSON.stringify(last).includes(full), nativeId);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaces and clears live output and saves the latest text if the turn fails", () =>
    Effect.gen(function* () {
      const acp = yield* openHarness({
        onPrompt: ({ emit }) =>
          emit(
            terminal("unfinished", { command: "make" }),
            terminalChunk("unfinished", "old"),
            terminal("unfinished", { output: { data: base64("new") } }),
            terminal("unfinished", { output: null }),
            terminalChunk("unfinished", "one\n"),
            terminalChunk("unfinished", "two\n"),
          ).pipe(Effect.andThen(Effect.fail(providerFailure))),
      });
      yield* acp.awaitTerminal;
      assert.equal(acp.terminalStatus(), "failed");
      const texts = liveTexts(acp.deltas());
      assert.deepEqual(texts.slice(0, 2), ["old", "new"]);
      assert.equal(texts.at(-1), "one\ntwo\n");
      assert.equal(acp.commands().at(-1)?.output, "one\ntwo\n");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("clears the live tail of a finished command that starts running again", () =>
    Effect.gen(function* () {
      const acp = yield* openHarness({
        onPrompt: ({ emit }) =>
          emit(
            tool("again", "execute"),
            toolChunk("again", "first run"),
            toolStatus("again", "completed"),
            tool("again", "execute", { rawOutput: { type: "Text", text: "second run" } }),
          ).pipe(Effect.as(END_TURN)),
      });
      yield* acp.awaitTerminal;
      assert.deepEqual(
        acp.deltas().map(({ chunk, replace }) => [chunk, replace]),
        [
          ["first run", true],
          ["second run", true],
        ],
      );
      assert.equal(acp.commands().at(-1)?.output, "second run");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores a linked terminal's command before streaming its output", () =>
    Effect.gen(function* () {
      const acp = yield* openHarness({
        onPrompt: ({ emit }) =>
          emit(
            terminal("term", { command: "npm run dev" }),
            tool("linked", "execute", { content: [{ type: "terminal", terminalId: "term" }] }),
            terminalChunk("term", "one"),
            terminalChunk("term", "two"),
          ).pipe(Effect.as(END_TURN)),
      });
      yield* acp.awaitTerminal;
      const linked = acp.commands().filter((row) => row.nativeItemRef?.nativeId === "linked");
      assert.deepEqual(
        linked.map((row) => [row.status, row.input, row.output]),
        [
          ["running", "", undefined],
          ["running", "npm run dev", "one"],
          ["completed", "npm run dev", "onetwo"],
        ],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  const rootOutput = [
    tool("build", "execute", { rawInput: { command: "make" } }),
    toolChunk("build", "one\n"),
    toolChunk("build", "two\n"),
    tool("report", "other"),
    toolChunk("report", "x".repeat(16 * 1024)),
    toolChunk("report", "END"),
  ];
  const childOutput = [
    tool("child-report", "other"),
    toolChunk("child-report", "x".repeat(16 * 1024)),
    toolChunk("child-report", "END"),
  ];
  const emitUnstoredOutput = ({ emit, emitChild }: AgentControl) =>
    emit(tool("worker", "other"), ...rootOutput).pipe(Effect.andThen(emitChild(...childOutput)));
  const lastRow = (items: ReadonlyArray<OrchestrationV2TurnItem>, nativeId: string) =>
    items.findLast((item) => item.nativeItemRef?.nativeId?.endsWith(nativeId) === true);
  const assertAllOutputStored = (
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    label: string,
    status?: string,
  ) => {
    const command = lastRow(items, "build");
    assert.equal(command?.type === "command_execution" ? command.output : null, "one\ntwo\n");
    assert.isTrue(JSON.stringify(lastRow(items, "report")).includes("xEND"), label);
    assert.isTrue(JSON.stringify(lastRow(items, ":tool:child-report")).includes("xEND"), label);
    if (status !== undefined) {
      assert.equal(command?.status, status, label);
      assert.equal(
        items.findLast((item) => item.nativeItemRef?.nativeId === "report")?.status,
        status,
      );
    }
  };

  it.effect.each<{
    readonly ending: string;
    readonly outcome: ReturnType<Runtime["prompt"]>;
    readonly terminalStatus: string;
  }>([
    { ending: "a completed turn", outcome: Effect.succeed(END_TURN), terminalStatus: "completed" },
    {
      ending: "a cancelled turn",
      outcome: Effect.succeed({ stopReason: "cancelled" as const }),
      terminalStatus: "cancelled",
    },
    { ending: "a failed turn", outcome: Effect.fail(providerFailure), terminalStatus: "failed" },
    { ending: "an agent crash", outcome: Effect.fail(processExit), terminalStatus: "failed" },
  ])("stores all unstored root and child output at $ending", ({ outcome, terminalStatus }) =>
    Effect.gen(function* () {
      const acp = yield* openHarness({
        flavor: { extractSubagentUpdate: extractWorker },
        onPrompt: (agent) => emitUnstoredOutput(agent).pipe(Effect.andThen(outcome)),
        onFinalizeScheduled: (delay) =>
          TestClock.adjust(delay).pipe(Effect.forkDetach, Effect.asVoid),
      });
      yield* acp.awaitTerminal;
      assert.equal(acp.terminalStatus(), terminalStatus);
      assertAllOutputStored(
        acp.items(),
        terminalStatus,
        terminalStatus === "completed" ? "completed" : undefined,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { kind: "Stop", force: false },
    { kind: "Force stop", force: true },
  ])("stores all unstored root and child output on $kind", ({ force }) =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const printed = yield* Deferred.make<void>();
      const acp = yield* openHarness({
        flavor: {
          extractSubagentUpdate: extractWorker,
          ...(force ? { terminateRuntimeProcessGroupOnInterrupt: true } : {}),
        },
        cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
        onPrompt: (agent) =>
          emitUnstoredOutput(agent).pipe(
            Effect.andThen(Deferred.succeed(printed, undefined)),
            Effect.andThen(Deferred.await(cancelled)),
            Effect.as({ stopReason: "cancelled" as const }),
          ),
      });
      yield* Deferred.await(printed);
      yield* acp.stop(force ? { requestRuntimeRestart: true } : undefined);
      yield* acp.awaitTerminal;
      assert.equal(acp.terminalStatus(), "interrupted");
      assert.equal(yield* Deferred.isDone(cancelled), !force);
      assertAllOutputStored(acp.items(), "stop", "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "stores output when the agent exits under a turn held for background work (ends turn: %s)",
    (endsTurn) =>
      Effect.gen(function* () {
        const settled = yield* Deferred.make<void>();
        const acp = yield* openHarness({
          flavor: {
            deferFinalizeForBackgroundWork: true,
            extractSubagentUpdate: extractWorker,
            ...(endsTurn ? { toolOutlivesPrompt: () => true } : {}),
          },
          onPrompt: (agent) =>
            emitUnstoredOutput(agent).pipe(
              Effect.andThen(Deferred.succeed(settled, undefined)),
              Effect.as(END_TURN),
            ),
        });
        yield* Deferred.await(settled);
        // The held turn still reports; only the exit stores what it printed.
        yield* acp.until(
          (event) =>
            event.type === "command_output.delta" &&
            liveTexts(acp.deltas()).at(-1) === "one\ntwo\n",
        );
        assert.equal(acp.commands().at(-1)?.output, undefined);
        yield* acp.crash;
        if (endsTurn) yield* acp.awaitTerminal;
        else {
          yield* acp.until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.output === "one\ntwo\n",
          );
          yield* acp.until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "report" &&
              JSON.stringify(event.turnItem).includes("xEND"),
          );
        }
        assertAllOutputStored(acp.items(), "exit", endsTurn ? "failed" : undefined);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["completed", "failed"] as const)(
    "stores held child output before the child settles as %s",
    (status) =>
      Effect.gen(function* () {
        const acp = yield* openHarness({
          flavor: { extractSubagentUpdate: extractWorker },
          onPrompt: ({ emit, emitChild }) =>
            emit(tool("worker", "other")).pipe(
              Effect.andThen(emitChild(...childOutput)),
              Effect.andThen(emit(toolStatus("worker", status))),
              // Nothing flushes a settled child again before the turn ends.
              Effect.andThen(emitChild(toolChunk("child-report", "LATE"))),
              Effect.as(END_TURN),
            ),
        });
        yield* acp.awaitTerminal;
        const items = acp.items();
        const flushed = items.findIndex((item) => JSON.stringify(item).includes('xEND"'));
        const settled = items.findIndex(
          (item) => item.type === "subagent" && item.status === status,
        );
        const late = items.findIndex((item) => JSON.stringify(item).includes("xENDLATE"));
        assert.isAtLeast(flushed, 0);
        assert.isBelow(flushed, settled);
        assert.isBelow(settled, late);
        // The child never completed the tool, and nothing after its end may reopen it.
        const ended = items
          .slice(settled)
          .filter((item) => item.nativeItemRef?.nativeId?.endsWith(":tool:child-report") === true);
        assert.isAtLeast(ended.length, 1);
        assert.isTrue(ended.every((item) => item.status === status));
        assert.equal(lastRow(items.slice(0, settled), ":tool:child-report")?.status, status);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends a child's open tools with the child and lets a real result replace that", () =>
    Effect.gen(function* () {
      const acp = yield* openHarness({
        flavor: { extractSubagentUpdate: extractWorker },
        onPrompt: ({ emit, emitChild }) =>
          emit(tool("worker", "other")).pipe(
            Effect.andThen(
              emitChild(tool("child-open", "other"), tool("child-result", "other"), {
                ...tool("child-pending", "other"),
                status: "pending",
              } as Update),
            ),
            Effect.andThen(emit(toolStatus("worker", "completed"))),
            Effect.andThen(
              emitChild(
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "child-open",
                  title: "Still going",
                },
                tool("child-late", "other"),
                toolStatus("child-result", "failed"),
                toolChunk("child-result", "why it failed"),
              ),
            ),
            Effect.as(END_TURN),
          ),
      });
      yield* acp.awaitTerminal;
      assert.deepEqual(
        ["child-open", "child-pending", "child-late", "child-result"].map(
          (id) => lastRow(acp.items(), `:tool:${id}`)?.status,
        ),
        ["completed", "completed", "completed", "failed"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { from: "another terminal", first: terminalChunk("first", "foo") },
    { from: "content chunks", first: toolChunk("linked", "foo") },
  ])("replaces live output when a command switches to a terminal from $from", ({ first }) =>
    Effect.gen(function* () {
      const read = yield* Deferred.make<void>();
      const acp = yield* openHarness({
        onPrompt: ({ emit }) =>
          emit(
            tool("linked", "execute", {
              content: [
                { type: "terminal", terminalId: "first" },
                { type: "terminal", terminalId: "second" },
              ],
            }),
            first,
          ).pipe(
            // A pending delta would absorb the next one.
            Effect.andThen(Deferred.await(read)),
            Effect.andThen(emit(terminalChunk("second", "ba"), terminalChunk("second", "r"))),
            Effect.as(END_TURN),
          ),
      });
      yield* acp.until((event) => event.type === "command_output.delta");
      assert.deepEqual(liveTexts(acp.deltas()), ["foo"]);
      yield* Deferred.succeed(read, undefined);
      yield* acp.awaitTerminal;
      assert.equal(liveTexts(acp.deltas()).at(-1), "bar");
      assert.equal(acp.commands().at(-1)?.output, "bar");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores empty output when a command's exit clears what it printed", () =>
    Effect.gen(function* () {
      const acp = yield* openHarness({
        onPrompt: ({ emit }) =>
          emit(
            terminal("cleared", { command: "clear" }),
            terminalChunk("cleared", "old"),
            terminal("cleared", { output: null, exitStatus: { exitCode: 0 } }),
          ).pipe(Effect.as(END_TURN)),
      });
      yield* acp.awaitTerminal;
      assert.equal(acp.commands().at(-1)?.status, "completed");
      assert.strictEqual(acp.commands().at(-1)?.output, "");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops an ended terminal's output and ignores its repeated exit in later turns", () =>
    Effect.gen(function* () {
      const exit = { exitStatus: { exitCode: 0 } };
      const relink = (terminalId: string) => [
        tool(`relinked-${terminalId}`, "execute", { content: [{ type: "terminal", terminalId }] }),
        terminal(terminalId, exit),
      ];
      const acp = yield* openHarness({
        onPrompt: ({ emit }, turn) =>
          (turn === 1
            ? emit(
                terminal("ended", { command: "make" }),
                terminalChunk("ended", "first turn"),
                terminal("ended", exit),
                terminal("outlives", { command: "serve" }),
                terminalChunk("outlives", "first turn"),
              )
            : emit(terminal("ended", exit), ...relink("ended"), ...relink("outlives"))
          ).pipe(Effect.as(END_TURN)),
      });
      yield* acp.awaitTerminal;
      const firstTurnRows = acp.commands().length;
      // This one exits between turns.
      yield* acp.agent.emit(terminal("outlives", exit));
      yield* acp.startTurn(2);
      yield* acp.until((event) => event.type === "turn.terminal");
      const later = acp.commands().slice(firstTurnRows);
      assert.isAbove(later.length, 0);
      for (const row of later) {
        assert.include(["relinked-ended", "relinked-outlives"], row.nativeItemRef?.nativeId);
        assert.notInclude(row.output ?? "", "first turn");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps output printed during finalization without reopening closed rows", () =>
    Effect.gen(function* () {
      const scheduled = yield* Deferred.make<Duration.Input>();
      const acp = yield* openHarness({
        flavor: {
          deferFinalizeForBackgroundWork: true,
          hasPendingReply: () => Effect.succeed(true),
        },
        onFinalizeScheduled: (delay) => Deferred.succeed(scheduled, delay).pipe(Effect.asVoid),
        onPrompt: ({ emit }) =>
          emit(
            terminal("build", { command: "make" }),
            terminalChunk("build", "x"),
            tool("linked", "execute", { content: [{ type: "terminal", terminalId: "exited" }] }),
            terminalChunk("exited", "prefix-"),
            terminal("exited", { exitStatus: { exitCode: 0 } }),
          ).pipe(Effect.as(END_TURN)),
        duringFinalize: ({ emit }) =>
          emit(
            terminalChunk("build", "END"),
            terminal("exited", { exitStatus: { exitCode: 0 } }),
            terminalChunk("exited", "suffix"),
          ),
      });
      yield* TestClock.adjust(yield* Deferred.await(scheduled));
      yield* acp.awaitTerminal;
      const build = acp.commands().findLast((row) => row.input === "make");
      assert.equal(build?.output, "xEND");
      assert.equal(build?.status, "completed");
      const linked = acp.commands().findLast((row) => row.nativeItemRef?.nativeId === "linked");
      assert.equal(linked?.output, "prefix-suffix");
      assert.equal(linked?.status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );
});
