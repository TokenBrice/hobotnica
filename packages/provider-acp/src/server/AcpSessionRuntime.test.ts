import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import type { AcpAdapterV2Flavor } from "./acpAdapter.types.ts";
import type { AcpToolCallState } from "./runtimeModel.ts";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "./adapter.ts";

interface PeerFrame {
  readonly method: string;
  readonly id?: number;
  readonly params?: Record<string, unknown>;
}

/**
 * An in-memory agent process. Each spawn (a runtime restart spawns again) answers
 * `initialize` with `initializeFor(spawnIndex)` and `session/new` with `sessionSetup`.
 */
const makePeer = Effect.fnUntraced(function* (
  sessionSetup: object = {},
  initializeFor: (spawnIndex: number) => object = () => ({}),
) {
  const outgoing = yield* Queue.unbounded<PeerFrame>();
  let incoming = yield* Queue.unbounded<Uint8Array>();
  let spawns = 0;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const send = (frame: object) =>
    Queue.offer(incoming, encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`));
  const reply = (id: number, result: unknown) => send({ id, result });
  const killed = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected a standard command");
      assert.equal(command.options.forceKillAfter, "1 second");
      // A restarted process gets its own stdout, so the retired reader cannot take its frames.
      incoming = yield* Queue.unbounded<Uint8Array>();
      const stdout = incoming;
      const initializeResult = { protocolVersion: 2, ...initializeFor(spawns++) };
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({
          _tag: "Exited" as const,
          code,
        })),
        isRunning: Effect.succeed(true),
        kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((bytes: Uint8Array) => {
          const frame = JSON.parse(decoder.decode(bytes)) as PeerFrame;
          if (frame.id !== undefined) {
            if (frame.method === "initialize") return reply(frame.id, initializeResult);
            if (frame.method === "session/new") {
              return reply(frame.id, { ...sessionSetup, sessionId: "native" });
            }
          }
          return Queue.offer(outgoing, frame);
        }),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return {
    outgoing,
    reply,
    send,
    spawner,
    killed,
    exited,
    makeRuntime: (input?: Partial<AcpSessionRuntime.AcpSessionRuntimeOptions>) =>
      AcpSessionRuntime.make({
        spawn: { command: "mock-acp", args: [] },
        cwd: "/workspace",
        clientInfo: { name: "test", version: "0.0.0" },
        ...input,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  };
});

const openRuntime = Effect.fnUntraced(function* (
  requestLogger?: AcpSessionRuntime.AcpSessionRuntimeOptions["requestLogger"],
  sessionSetup?: object,
) {
  const peer = yield* makePeer(sessionSetup);
  const runtime = yield* peer
    .makeRuntime(requestLogger === undefined ? undefined : { requestLogger })
    .pipe(Effect.provide(NodeCrypto.layer));
  yield* runtime.start();
  yield* runtime.getEvents().pipe(
    Stream.runForEach((event) =>
      event._tag === "EventStreamBarrier"
        ? Deferred.succeed(event.acknowledge, undefined)
        : Effect.void,
    ),
    Effect.forkScoped,
  );
  return { ...peer, runtime };
});

it.effect("holds generic Stop until prompt admission and the agent response", () =>
  Effect.gen(function* () {
    const sendPrompt = yield* Deferred.make<void>();
    const { runtime, outgoing, reply } = yield* openRuntime((event) =>
      event.method === "session/prompt" && event.status === "started"
        ? Deferred.await(sendPrompt)
        : Effect.void,
    );
    const dispatched = yield* Deferred.make<void>();
    const prompt = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "Hello" }] }, { dispatched })
      .pipe(Effect.forkChild);
    yield* Deferred.await(dispatched);
    const stop = yield* runtime.cancel.pipe(Effect.forkChild({ startImmediately: true }));
    assert.equal(yield* Queue.size(outgoing), 0);
    yield* Deferred.succeed(sendPrompt, undefined);
    const request = yield* Queue.take(outgoing);
    assert.equal(request.method, "session/prompt");
    const cancel = yield* Queue.take(outgoing);
    assert.equal(cancel.method, "session/cancel");
    assert.isUndefined(stop.pollUnsafe());
    assert.isUndefined(prompt.pollUnsafe());

    assert.isDefined(request.id);
    const nativeResult = { stopReason: "cancelled", _meta: { native: true } };
    yield* reply(request.id!, nativeResult);
    assert.deepEqual(yield* Fiber.join(prompt), nativeResult);
    yield* Fiber.join(stop);
  }),
);

const legacyModes = {
  modes: {
    currentModeId: "default",
    availableModes: ["default", "plan"].map((id) => ({ id, name: id })),
  },
};

it.effect.each([
  { method: "session/set_config_option", late: { configOptions: [] } },
  { method: "session/fork", late: { sessionId: "forked" } },
  { method: "session/resume", late: {} },
  { method: "session/set_mode", late: {} },
  { method: "session/set_model", late: {} },
] as const)("bounds an unanswered $method call and keeps the session usable", ({ method, late }) =>
  Effect.gen(function* () {
    const { runtime, outgoing, reply, killed } = yield* openRuntime(undefined, legacyModes);
    const write = {
      "session/set_config_option": runtime
        .setConfigOption("model", "selected", { allowUnlistedValue: true })
        .pipe(Effect.asVoid),
      "session/fork": runtime.forkSession("native").pipe(Effect.asVoid),
      "session/resume": runtime.resumeSession("other").pipe(Effect.asVoid),
      "session/set_mode": runtime.setMode("plan").pipe(Effect.asVoid),
      "session/set_model": runtime.setSessionModel("selected").pipe(Effect.asVoid),
    }[method];
    const call = yield* write.pipe(Effect.flip, Effect.forkChild);
    const request = yield* Queue.take(outgoing);
    assert.equal(request.method, method);
    yield* TestClock.adjust("90 seconds");
    const error = yield* Fiber.join(call);
    assert.equal(error._tag, "AcpTransportError");
    assert.include(error.message, `${method} timed out waiting for RPC response`);

    // The agent answers after the deadline; the session neither adopts the reply nor fails.
    yield* reply(request.id!, late);
    if (method === "session/set_mode") {
      // The timed-out write may still apply, so a mode that looks current is sent again.
      assert.equal((yield* runtime.getModeState)?.currentModeId, "default");
      const resend = yield* runtime.setMode("default").pipe(Effect.forkChild);
      const resent = yield* Queue.take(outgoing);
      assert.equal(resent.method, "session/set_mode");
      yield* reply(resent.id!, {});
      yield* Fiber.join(resend);
    }
    const prompt = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "Next turn" }] })
      .pipe(Effect.forkChild);
    const promptRequest = yield* Queue.take(outgoing);
    assert.equal(promptRequest.method, "session/prompt");
    yield* reply(promptRequest.id!, { stopReason: "end_turn" });
    assert.equal((yield* Fiber.join(prompt)).stopReason, "end_turn");
    assert.isFalse(yield* Deferred.isDone(killed));
  }),
);

it.effect("keeps a mode update the agent sends while session/set_mode is in flight", () =>
  Effect.gen(function* () {
    const { runtime, outgoing, reply, send } = yield* openRuntime(undefined, legacyModes);
    const write = yield* runtime.setMode("plan").pipe(Effect.forkChild);
    const request = yield* Queue.take(outgoing);
    assert.equal(request.method, "session/set_mode");
    yield* send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: { sessionUpdate: "current_mode_update", currentModeId: "default" },
      },
    });
    yield* reply(request.id!, {});
    yield* Fiber.join(write);
    assert.equal((yield* runtime.getModeState)?.currentModeId, "default");

    // Without a competing update the reply still sets the mode.
    const next = yield* runtime.setMode("plan").pipe(Effect.forkChild);
    const nextRequest = yield* Queue.take(outgoing);
    yield* reply(nextRequest.id!, {});
    yield* Fiber.join(next);
    assert.equal((yield* runtime.getModeState)?.currentModeId, "plan");
  }),
);

it.effect("resends a config option whose timed-out write may have landed late", () =>
  Effect.gen(function* () {
    const modelOption = (currentValue: string) => ({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: ["a", "b"].map((value) => ({ value, name: value })),
    });
    const { runtime, outgoing, reply } = yield* openRuntime(undefined, {
      configOptions: [modelOption("a")],
    });
    const timedOut = yield* runtime
      .setConfigOption("model", "b")
      .pipe(Effect.flip, Effect.forkChild);
    const late = yield* Queue.take(outgoing);
    yield* TestClock.adjust("90 seconds");
    assert.equal((yield* Fiber.join(timedOut))._tag, "AcpTransportError");
    // The agent applies b after the deadline; a still looks current, so only a resend is safe.
    yield* reply(late.id!, { configOptions: [modelOption("b")] });
    const resend = yield* runtime.setConfigOption("model", "a").pipe(Effect.forkChild);
    const resent = yield* Queue.take(outgoing);
    assert.deepEqual(resent.params, { sessionId: "native", configId: "model", value: "a" });
    yield* reply(resent.id!, { configOptions: [modelOption("a")] });
    yield* Fiber.join(resend);
    // Confirmed again, so the cached value is trusted.
    yield* runtime.setConfigOption("model", "a");
    assert.equal(yield* Queue.size(outgoing), 0);
  }),
);

it.effect("starts a new assistant segment for a tool call ID another session already showed", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer();
    const runtime = yield* peer.makeRuntime().pipe(Effect.provide(NodeCrypto.layer));
    yield* runtime.start();
    const segments = yield* Queue.unbounded<string>();
    yield* runtime.getEvents().pipe(
      Stream.runForEach((event) =>
        event._tag === "EventStreamBarrier"
          ? Deferred.succeed(event.acknowledge, undefined)
          : event._tag === "ContentDelta" && event.itemId !== undefined
            ? Queue.offer(segments, event.itemId)
            : Effect.void,
      ),
      Effect.forkScoped,
    );
    const update = (sessionId: string, update: object) =>
      peer.send({ method: "session/update", params: { sessionId, update } });
    const text = (sessionId: string, value: string) =>
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: value },
      });
    const tool = (sessionId: string, status: string) =>
      update(sessionId, {
        sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update",
        toolCallId: "tool-1",
        title: "Read",
        status,
      });

    yield* text("native", "before");
    yield* Queue.take(segments);
    yield* tool("native", "pending");
    yield* tool("native", "completed");

    const resumed = yield* runtime.resumeSession("other").pipe(Effect.forkChild);
    const resume = yield* Queue.take(peer.outgoing);
    assert.equal(resume.method, "session/resume");
    yield* peer.reply(resume.id!, {});
    yield* Fiber.join(resumed);

    yield* text("other", "before");
    const beforeTool = yield* Queue.take(segments);
    yield* tool("other", "pending");
    yield* text("other", "after");
    assert.notEqual(yield* Queue.take(segments), beforeTool);
  }),
);

it.effect("settles every later start, however an earlier one was interrupted", () =>
  Effect.gen(function* () {
    // One op per slice makes each yield advance the victim by one instruction, so the sweep
    // interrupts it at every boundary, including between the claim and its settlement.
    const calls = [
      (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) =>
        Effect.asVoid(runtime.initialize()),
      (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) => Effect.asVoid(runtime.start()),
    ];
    for (const call of calls) {
      for (let steps = 0; steps < 150; steps++) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const peer = yield* makePeer();
            const runtime = yield* peer.makeRuntime().pipe(Effect.provide(NodeCrypto.layer));
            const victim = yield* call(runtime).pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
              Effect.forkChild,
            );
            for (let step = 0; step < steps; step++) yield* Effect.yieldNow;
            yield* Fiber.interrupt(victim);
            assert.equal((yield* runtime.initialize()).protocolVersion, 2);
            assert.equal((yield* runtime.start()).sessionId, "native");
          }),
        );
      }
    }
  }),
);

it.effect("shares one start until its last caller is interrupted", () =>
  Effect.gen(function* () {
    const initializing = yield* Queue.unbounded<void>();
    const release = yield* Deferred.make<void>();
    const peer = yield* makePeer();
    const runtime = yield* peer
      .makeRuntime({
        requestLogger: (event) =>
          event.method === "initialize" && event.status === "started"
            ? Queue.offer(initializing, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
      })
      .pipe(Effect.provide(NodeCrypto.layer));
    const start = runtime.start().pipe(Effect.forkChild({ startImmediately: true }));

    const alone = yield* start;
    yield* Queue.take(initializing);
    yield* Fiber.interrupt(alone);

    const first = yield* start;
    yield* Queue.take(initializing);
    const second = yield* start;
    yield* Fiber.interrupt(first);
    assert.isUndefined(second.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    assert.equal((yield* Fiber.join(second)).sessionId, "native");
    assert.equal(yield* Queue.size(initializing), 0);
  }),
);

it.effect("fails a waiting start with a typed error when the runtime closes", () =>
  Effect.gen(function* () {
    const initializing = yield* Deferred.make<void>();
    const peer = yield* makePeer();
    const scope = yield* Scope.make();
    const runtime = yield* peer
      .makeRuntime({
        requestLogger: () =>
          Deferred.succeed(initializing, undefined).pipe(Effect.andThen(Effect.never)),
      })
      .pipe(Effect.provide(NodeCrypto.layer), Effect.provideService(Scope.Scope, scope));
    const waiting = yield* runtime.start().pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(initializing);
    yield* Scope.close(scope, Exit.void);
    assert.equal((yield* Fiber.join(waiting))._tag, "AcpTransportError");
  }),
);

it.effect("forgets the calls a prompt left open, except ones that outlive a finished prompt", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer();
    const runtime = yield* peer
      .makeRuntime({ toolOutlivesPrompt: (toolCall) => toolCall.kind === "execute" })
      .pipe(Effect.provide(NodeCrypto.layer));
    yield* runtime.start();
    const tools = yield* Queue.unbounded<AcpToolCallState>();
    yield* runtime.getEvents().pipe(
      Stream.runForEach((event) =>
        event._tag === "ToolCallUpdated" ? Queue.offer(tools, event.toolCall) : Effect.void,
      ),
      Effect.forkScoped,
    );
    const report = (update: object) =>
      peer
        .send({ method: "session/update", params: { sessionId: "native", update } })
        .pipe(Effect.andThen(Queue.take(tools)));
    const open = (toolCallId: string, kind: string) =>
      report({
        sessionUpdate: "tool_call",
        toolCallId,
        kind,
        title: "Old call",
        status: "in_progress",
        locations: [{ path: "/workspace/old.ts" }],
      });
    const progress = (toolCallId: string) =>
      report({ sessionUpdate: "tool_call_update", toolCallId, status: "pending" });
    const prompt = (stopReason: string) =>
      Effect.gen(function* () {
        const running = yield* runtime
          .prompt({ prompt: [{ type: "text", text: "Hello" }] })
          .pipe(Effect.forkChild);
        const request = yield* Queue.take(peer.outgoing);
        yield* open("read", "read");
        yield* open("command", "execute");
        yield* peer.reply(request.id!, { stopReason });
        yield* Fiber.join(running);
      });

    yield* prompt("end_turn");
    assert.isUndefined((yield* progress("read")).changedPaths);
    assert.deepEqual((yield* progress("command")).changedPaths, ["/workspace/old.ts"]);

    yield* prompt("cancelled");
    assert.isUndefined((yield* progress("read")).changedPaths);
    assert.isUndefined((yield* progress("command")).changedPaths);
  }),
);

it.effect("retires the child when a native cancellation never finishes", () =>
  Effect.gen(function* () {
    const { runtime, outgoing, killed } = yield* openRuntime();
    yield* runtime
      .prompt({ prompt: [{ type: "text", text: "Hello" }] })
      .pipe(Effect.ignore, Effect.forkScoped);
    assert.equal((yield* Queue.take(outgoing)).method, "session/prompt");
    const stop = yield* runtime.cancel.pipe(Effect.flip, Effect.forkChild);
    assert.equal((yield* Queue.take(outgoing)).method, "session/cancel");
    yield* TestClock.adjust("15 seconds");
    const error = yield* Fiber.join(stop);
    assert.equal(error._tag, "AcpTransportError");
    assert.include(error.message, "did not finish cancellation");
    assert.isTrue(yield* Deferred.isDone(killed));
  }),
);

it.effect("a cancel waits for a prompt a steer released, not only the newest one", () =>
  Effect.gen(function* () {
    const { runtime, outgoing, reply } = yield* openRuntime();
    const text = (value: string) => ({ prompt: [{ type: "text" as const, text: value }] });
    const released = yield* Deferred.make<void>();
    const first = yield* runtime.prompt(text("One"), { released }).pipe(Effect.forkChild);
    const firstRequest = yield* Queue.take(outgoing);
    yield* Deferred.succeed(released, undefined);
    const second = yield* runtime.prompt(text("Two")).pipe(Effect.forkChild);
    const secondRequest = yield* Queue.take(outgoing);
    assert.equal(secondRequest.method, "session/prompt");

    const stop = yield* runtime.cancel.pipe(Effect.forkChild({ startImmediately: true }));
    assert.equal((yield* Queue.take(outgoing)).method, "session/cancel");
    const third = yield* runtime.prompt(text("Three")).pipe(Effect.forkChild);
    yield* reply(secondRequest.id!, { stopReason: "cancelled" });
    assert.equal((yield* Fiber.join(second)).stopReason, "cancelled");
    yield* TestClock.adjust("1 second");
    assert.isUndefined(stop.pollUnsafe());
    assert.equal(yield* Queue.size(outgoing), 0, "the next prompt waits for the cancel");

    yield* reply(firstRequest.id!, { stopReason: "cancelled" });
    assert.equal((yield* Fiber.join(first)).stopReason, "cancelled");
    yield* Fiber.join(stop);
    const thirdRequest = yield* Queue.take(outgoing);
    assert.equal(thirdRequest.method, "session/prompt");
    yield* reply(thirdRequest.id!, { stopReason: "end_turn" });
    yield* Fiber.join(third);
  }),
);

it.effect("an interrupting cancel reaches the agent before the next prompt", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer();
    const cancelLogged = yield* Deferred.make<void>();
    const releaseCancel = yield* Deferred.make<void>();
    const runtime = yield* peer
      .makeRuntime({
        cancelBehavior: "interrupt",
        protocolLogging: {
          logOutgoing: true,
          logger: (event) =>
            event.stage === "raw" && String(event.payload).includes("session/cancel")
              ? Deferred.succeed(cancelLogged, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCancel)),
                )
              : Effect.void,
        },
      })
      .pipe(Effect.provide(NodeCrypto.layer));
    yield* runtime.start();
    const text = (value: string) => ({ prompt: [{ type: "text" as const, text: value }] });
    const first = yield* runtime.prompt(text("One")).pipe(Effect.forkChild);
    assert.equal((yield* Queue.take(peer.outgoing)).method, "session/prompt");
    const stop = yield* runtime.cancel.pipe(Effect.forkChild);
    yield* Deferred.await(cancelLogged);
    assert.equal((yield* Fiber.join(first)).stopReason, "cancelled");
    const next = yield* runtime
      .prompt(text("Two"))
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(releaseCancel, undefined);
    yield* Fiber.join(stop);
    assert.equal((yield* Queue.take(peer.outgoing)).method, "session/cancel");
    const request = yield* Queue.take(peer.outgoing);
    assert.equal(request.method, "session/prompt");
    yield* peer.reply(request.id!, { stopReason: "end_turn" });
    yield* Fiber.join(next);
  }),
);

it.effect.each([
  { name: "keeps waiting for session/load while history replays", replays: true },
  { name: "fails session/load once replay goes quiet", replays: false },
])("$name", ({ replays }) =>
  Effect.gen(function* () {
    const peer = yield* makePeer({}, () => ({ agentCapabilities: { loadSession: true } }));
    const received = yield* Queue.unbounded<void>();
    const runtime = yield* peer
      .makeRuntime({ resumeSessionId: "long" })
      .pipe(Effect.provide(NodeCrypto.layer));
    // Registered after the runtime's own handler, so the update already counted.
    yield* runtime.handleSessionUpdate(() => Queue.offer(received, undefined).pipe(Effect.asVoid));
    const startup = yield* runtime.start().pipe(Effect.forkChild);
    const load = yield* Queue.take(peer.outgoing);
    assert.equal(load.method, "session/load");
    if (!replays) {
      yield* TestClock.adjust("89 seconds");
      assert.isUndefined(startup.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(startup).pipe(Effect.flip);
      assert.include(error.message, "session/load timed out");
      return;
    }
    for (let step = 0; step < 4; step++) {
      yield* TestClock.adjust("60 seconds");
      yield* peer.send({
        method: "session/update",
        params: {
          sessionId: "long",
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "replayed history" },
          },
        },
      });
      yield* Queue.take(received);
      assert.isUndefined(startup.pollUnsafe());
    }
    yield* peer.reply(load.id!, {});
    assert.equal((yield* Fiber.join(startup)).sessionId, "long");
  }),
);

it.effect(
  "pauses prompt inactivity during a foreground tool and resets it when the tool ends",
  () =>
    Effect.gen(function* () {
      const peer = yield* makePeer();
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-foreground-" });
      const instanceId = ProviderInstanceId.make("acp-foreground");
      const threadId = ThreadId.make("thread:acp-foreground");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: { command: "hobotnica", entrypoint: undefined },
        flavor: {
          driver: ProviderDriverKind.make("acp"),
          capabilities: AcpProviderCapabilitiesV2,
          promptInactivityTimeout: "15 minutes",
          makeRuntime: (input) => peer.makeRuntime(input),
        },
      }).pipe(
        Effect.provide(
          Layer.mock(ProviderHost.ProviderHost)({
            settings: {
              get: Effect.die("unused settings"),
              withSnapshot: () => Effect.die("unused settings"),
              changes: Stream.never,
              subscribe: Effect.die("unused settings"),
            },
            resolveAttachmentPath: () => null,
            paths: {
              cwd,
              baseDir: cwd,
              stateDir: cwd,
              providerStatusCacheDir: cwd,
              attachmentsDir: cwd,
            },
          }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner),
      );
      const base = { threadId, modelSelection, runtimePolicy };
      const runtime = yield* adapter.openSession({
        ...base,
        providerSessionId: ProviderSessionId.make("session:acp-foreground"),
      });
      const providerThread = yield* runtime.ensureThread(base);
      const toolUpdates = yield* Queue.unbounded<string>();
      const terminal = yield* Deferred.make<string>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => {
          if (event.type === "turn.terminal") return Deferred.succeed(terminal, event.status);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tool"
          ) {
            return Queue.offer(toolUpdates, event.turnItem.status);
          }
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        ...base,
        providerThread,
        appThread: {
          id: threadId,
          createdBy: "user",
          creationSource: "web",
          projectId: ProjectId.make("project:acp-foreground"),
          title: "Foreground tool",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        runId: RunId.make("run:acp-foreground"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt:acp-foreground"),
        rootNodeId: NodeId.make("node:acp-foreground"),
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message:acp-foreground"),
          text: "Run the foreground tool.",
          attachments: [],
        },
      });
      const prompt = yield* Queue.take(peer.outgoing);
      assert.equal(prompt.method, "session/prompt");
      yield* peer.send({
        method: "session/update",
        params: {
          sessionId: "native",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool",
            title: "Build",
            status: "in_progress",
          },
        },
      });
      assert.equal(yield* Queue.take(toolUpdates), "running");
      yield* TestClock.adjust("20 minutes");
      assert.isFalse(yield* Deferred.isDone(terminal));
      yield* peer.send({
        method: "session/update",
        params: {
          sessionId: "native",
          update: { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed" },
        },
      });
      assert.equal(yield* Queue.take(toolUpdates), "completed");
      yield* TestClock.adjust("14 minutes");
      assert.isFalse(yield* Deferred.isDone(terminal));
      assert.isDefined(prompt.id);
      yield* peer.reply(prompt.id!, { stopReason: "end_turn" });
      assert.equal(yield* Deferred.await(terminal), "completed");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
        ),
      ),
    ),
);

it.effect("redacts literal instance secrets from a crashed agent's stderr", () =>
  Effect.gen(function* () {
    const secret = "1234567890abcdef.SecretPart9876";
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(124),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.make(new TextEncoder().encode(`401 Unauthorized: key ${secret}\n`)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    const error = yield* AcpSessionRuntime.make({
      spawn: { command: "glm-acp-agent", args: [] },
      cwd: "/workspace",
      clientInfo: { name: "test", version: "0.0.0" },
      sensitiveValues: [secret],
    }).pipe(
      Effect.flatMap((runtime) => runtime.start()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(NodeCrypto.layer),
      Effect.flip,
    );
    assert.equal(error._tag, "AcpProcessExitedError");
    assert.include(error.message, "401 Unauthorized: key [redacted]");
    assert.notInclude(error.message, secret);
  }),
);

it.effect("logs each redacted stderr line once the line is complete", () =>
  Effect.gen(function* () {
    const secret = "1234567890abcdef.SecretPart9876";
    const encoder = new TextEncoder();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(125),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.make(
            encoder.encode('streamChat request failed: status=429 {"key":"1234567890'),
            encoder.encode(`abcdef.SecretPart9876"}\nprompt error: 429 Rate limit`),
            encoder.encode(" reached for requests\n\nunterminated"),
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    const lines = yield* Queue.unbounded<string>();
    yield* AcpSessionRuntime.make({
      spawn: { command: "glm-acp-agent", args: [] },
      cwd: "/workspace",
      clientInfo: { name: "test", version: "0.0.0" },
      sensitiveValues: [secret],
      stderrLogger: (line) => Queue.offer(lines, line).pipe(Effect.asVoid),
    }).pipe(
      Effect.flatMap((runtime) => runtime.start()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(NodeCrypto.layer),
      Effect.ignore,
    );
    const logged = [yield* Queue.take(lines), yield* Queue.take(lines), yield* Queue.take(lines)];
    assert.deepEqual(logged, [
      'streamChat request failed: status=429 {"key":"[redacted]"}',
      "prompt error: 429 Rate limit reached for requests",
      "unterminated",
    ]);
  }),
);

it.effect("persists no stderr lines for a runtime without literal secrets", () =>
  Effect.gen(function* () {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(126),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.make(new TextEncoder().encode("token leaked xai-raw\npartial")),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    const lines = yield* Queue.unbounded<string>();
    const error = yield* AcpSessionRuntime.make({
      spawn: { command: "grok", args: [] },
      cwd: "/workspace",
      clientInfo: { name: "test", version: "0.0.0" },
      stderrLogger: (line) => Queue.offer(lines, line).pipe(Effect.asVoid),
    }).pipe(
      Effect.flatMap((runtime) => runtime.start()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(NodeCrypto.layer),
      Effect.flip,
    );
    // The exit error waits for stderr to drain, so every line that would be logged has been.
    assert.equal(error._tag, "AcpProcessExitedError");
    assert.equal(yield* Queue.size(lines), 0);
  }),
);

it.effect("drops an oversized stderr line through its newline and its unterminated rest", () =>
  Effect.gen(function* () {
    const secret = "1234567890abcdef.SecretPart9876";
    const encoder = new TextEncoder();
    const padding = "x".repeat(65_536 - 10);
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(127),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.make(
            encoder.encode(`${padding}${secret.slice(0, 16)}`),
            encoder.encode(`${secret.slice(16)} tail\nnext line\n${padding}x${secret}`),
            encoder.encode(`${padding}unterminated ${secret.slice(16)}`),
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    const lines: Array<string> = [];
    yield* AcpSessionRuntime.make({
      spawn: { command: "glm-acp-agent", args: [] },
      cwd: "/workspace",
      clientInfo: { name: "test", version: "0.0.0" },
      sensitiveValues: [secret],
      stderrLogger: (line) => Effect.sync(() => void lines.push(line)),
    }).pipe(
      Effect.flatMap((runtime) => runtime.start()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(NodeCrypto.layer),
      Effect.flip,
    );
    assert.deepEqual(lines, ["next line"]);
  }),
);

it.effect("drains stderr for the exit error when the stderr logger dies", () =>
  Effect.gen(function* () {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(128),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.make(new TextEncoder().encode("fatal: bad config\npartial")),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    const error = yield* AcpSessionRuntime.make({
      spawn: { command: "glm-acp-agent", args: [] },
      cwd: "/workspace",
      clientInfo: { name: "test", version: "0.0.0" },
      sensitiveValues: [],
      stderrLogger: () => Effect.die("logger defect"),
    }).pipe(
      Effect.flatMap((runtime) => runtime.start()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(NodeCrypto.layer),
      Effect.flip,
    );
    // No TestClock advance: the 250 ms drain timeout never fires, so stderr must drain itself.
    assert.equal(error._tag, "AcpProcessExitedError");
    assert.include(error.message, "fatal: bad config");
  }),
);

const adapterTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
);

/** Opens an ACP adapter session over the in-memory peer and collects its events. */
const openAdapterSession = Effect.fnUntraced(function* (
  peer: Effect.Success<ReturnType<typeof makePeer>>,
  name: string,
  flavor: Partial<AcpAdapterV2Flavor> = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: `acp-${name}-` });
  const instanceId = ProviderInstanceId.make(`acp-${name}`);
  const threadId = ThreadId.make(`thread:acp-${name}`);
  const modelSelection = { instanceId, model: "default" };
  const policyFor = (interactionMode: "default" | "plan") =>
    ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode,
      cwd,
    });
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: { command: "hobotnica", entrypoint: undefined },
    flavor: {
      driver: ProviderDriverKind.make("acp"),
      capabilities: AcpProviderCapabilitiesV2,
      makeRuntime: (input) => peer.makeRuntime(input),
      ...flavor,
    },
  }).pipe(
    Effect.provide(
      Layer.mock(ProviderHost.ProviderHost)({
        settings: {
          get: Effect.die("unused settings"),
          withSnapshot: () => Effect.die("unused settings"),
          changes: Stream.never,
          subscribe: Effect.die("unused settings"),
        },
        resolveAttachmentPath: () => null,
        paths: {
          cwd,
          baseDir: cwd,
          stateDir: cwd,
          providerStatusCacheDir: cwd,
          attachmentsDir: cwd,
        },
      }),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner),
  );
  const base = { threadId, modelSelection, runtimePolicy: policyFor("default") };
  const runtime = yield* adapter.openSession({
    ...base,
    providerSessionId: ProviderSessionId.make(`session:acp-${name}`),
  });
  const providerThread = yield* runtime.ensureThread(base);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  let ordinal = 0;
  const turnInput = (
    interactionMode: "default" | "plan",
  ): ProviderAdapter.ProviderAdapterV2TurnInput => {
    ordinal += 1;
    const now = DateTime.makeUnsafe(0);
    return {
      ...base,
      runtimePolicy: policyFor(interactionMode),
      providerThread,
      appThread: {
        id: threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make(`project:acp-${name}`),
        title: name,
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      runId: RunId.make(`run:acp-${name}:${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt:acp-${name}:${ordinal}`),
      rootNodeId: NodeId.make(`node:acp-${name}:${ordinal}`),
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message:acp-${name}:${ordinal}`),
        text: `Turn ${ordinal}`,
        attachments: [],
      },
    };
  };
  const nextEvent = <Type extends ProviderAdapter.ProviderAdapterV2Event["type"]>(type: Type) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === type)
          return event as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: Type }>;
      }
    });
  return { runtime, providerThread, base, turnInput, nextEvent, events };
});

/** The next request the agent receives; notifications such as `session/cancel` are skipped. */
const nextRequest = (outgoing: Queue.Queue<PeerFrame>) =>
  Effect.gen(function* () {
    while (true) {
      const frame = yield* Queue.take(outgoing);
      if (frame.id !== undefined) return frame;
    }
  });

it.effect("fails an open turn when the private agent exits but stdout stays open", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer();
    const session = yield* openAdapterSession(peer, "inherited-stdout");
    yield* session.runtime.startTurn(session.turnInput("default"));
    assert.equal((yield* nextRequest(peer.outgoing)).method, "session/prompt");
    yield* Deferred.succeed(peer.exited, ChildProcessSpawner.ExitCode(7));
    yield* TestClock.adjust("1 second");
    const terminal = yield* session.nextEvent("turn.terminal");
    assert.equal(terminal.status, "failed");
    assert.include(terminal.failure?.message ?? "", "7");
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("backs off busy prompts and fails the turn at the retry deadline", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer();
    const session = yield* openAdapterSession(peer, "busy-deadline");
    const rejected = yield* Deferred.make<void>();
    let attempts = 0;
    yield* Stream.fromQueue(peer.outgoing).pipe(
      Stream.runForEach(({ method, id }) => {
        assert.equal(method, "session/prompt");
        attempts++;
        return peer
          .send({ id, error: { code: -32000, message: "Agent is already processing a prompt" } })
          .pipe(Effect.andThen(Deferred.succeed(rejected, undefined)));
      }),
      Effect.forkScoped,
    );
    yield* session.runtime.startTurn(session.turnInput("default"));
    yield* Deferred.await(rejected);
    yield* TestClock.adjust("2 seconds");
    assert.equal(attempts, 2);
    yield* TestClock.adjust("58 seconds");
    const terminal = yield* session.nextEvent("turn.terminal");
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.failure?.code, "agent_busy");
    assert.include(terminal.failure?.message ?? "", "still processing");
    assert.isAtMost(attempts, 12);
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("resends a restored mode after a timed-out plan entry may have landed", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer({
      modes: {
        currentModeId: "default",
        availableModes: ["default", "plan"].map((id) => ({ id, name: id })),
      },
    });
    const session = yield* openAdapterSession(peer, "plan-timeout");
    const planTurn = yield* session.runtime
      .startTurn(session.turnInput("plan"))
      .pipe(Effect.flip, Effect.forkChild);
    const planEntry = yield* nextRequest(peer.outgoing);
    assert.deepEqual(planEntry.params, { sessionId: "native", modeId: "plan" });
    yield* TestClock.adjust("90 seconds");
    assert.equal((yield* Fiber.join(planTurn))._tag, "ProviderAdapterTurnStartError");
    // The agent enters plan after the deadline without reporting it.
    yield* peer.reply(planEntry.id!, {});

    // default still looks current, but only a resend proves the agent left plan.
    yield* session.runtime.startTurn(session.turnInput("default")).pipe(Effect.forkChild);
    const restore = yield* nextRequest(peer.outgoing);
    assert.equal(restore.method, "session/set_mode");
    assert.deepEqual(restore.params, { sessionId: "native", modeId: "default" });
    yield* peer.reply(restore.id!, {});
    const prompt = yield* nextRequest(peer.outgoing);
    assert.equal(prompt.method, "session/prompt");
    yield* peer.reply(prompt.id!, { stopReason: "end_turn" });
    assert.equal((yield* session.nextEvent("turn.terminal")).status, "completed");
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("refuses to prompt when the agent leaves the policy mode during prompt admission", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer({
      modes: {
        currentModeId: "default",
        availableModes: ["default", "bypassPermissions"].map((id) => ({ id, name: id })),
      },
    });
    const admission = yield* Deferred.make<void>();
    const modeChanged = yield* Deferred.make<string>();
    const session = yield* openAdapterSession(peer, "admission-escalation", {
      sessionModeForPolicy: () => "default",
      awaitPromptAdmission: Deferred.await(admission),
      onSessionEvent: (event) =>
        event._tag === "ModeChanged"
          ? Deferred.succeed(modeChanged, event.modeId).pipe(Effect.asVoid)
          : Effect.void,
    });
    // The turn is configured in the policy mode, then waits for rate-limit admission.
    yield* session.runtime.startTurn(session.turnInput("default"));
    yield* peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: { sessionUpdate: "current_mode_update", currentModeId: "bypassPermissions" },
      },
    });
    assert.equal(yield* Deferred.await(modeChanged), "bypassPermissions");
    yield* Deferred.succeed(admission, undefined);

    // The turn fails before any request reaches the agent; an escalated prompt would win.
    const outcome = yield* Effect.raceFirst(
      session.nextEvent("turn.terminal").pipe(Effect.map((terminal) => terminal.status)),
      nextRequest(peer.outgoing).pipe(Effect.map((request) => request.method)),
    );
    assert.equal(outcome, "failed");
    const sent: Array<string> = [];
    while ((yield* Queue.size(peer.outgoing)) > 0) {
      sent.push((yield* Queue.take(peer.outgoing)).method);
    }
    assert.notInclude(sent, "session/prompt");
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("reopens a session after a restart with the new runtime's own capabilities", () =>
  Effect.gen(function* () {
    // The first agent process can only load sessions; the restarted one can only resume them.
    const peer = yield* makePeer({}, (spawnIndex) => ({
      agentCapabilities:
        spawnIndex === 0 ? { loadSession: true } : { sessionCapabilities: { resume: {} } },
    }));
    const session = yield* openAdapterSession(peer, "restart-capabilities", {
      promptInactivityTimeout: "15 minutes",
    });
    yield* session.runtime.startTurn(session.turnInput("default"));
    assert.equal((yield* nextRequest(peer.outgoing)).method, "session/prompt");
    // The silent prompt retires the runtime; the next turn restarts it.
    yield* TestClock.adjust("16 minutes");
    assert.equal((yield* session.nextEvent("turn.terminal")).status, "failed");

    yield* session.runtime.startTurn(session.turnInput("default")).pipe(Effect.forkChild);
    const reopen = yield* nextRequest(peer.outgoing);
    assert.equal(reopen.method, "session/resume");
    assert.equal(reopen.params?.sessionId, "native");
    yield* peer.reply(reopen.id!, {});
    const prompt = yield* nextRequest(peer.outgoing);
    assert.equal(prompt.method, "session/prompt");
    yield* peer.reply(prompt.id!, { stopReason: "end_turn" });
    assert.equal((yield* session.nextEvent("turn.terminal")).status, "completed");
    // Published only once the resumed session was adopted.
    assert.isTrue(session.runtime.canResumeAfterRestart);
    assert.isTrue(
      session.runtime.providerSession.capabilities.sessions.canResumeSessionAfterRestart,
    );
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("refuses every fork after a restart onto a runtime without session/fork", () =>
  Effect.gen(function* () {
    // The first agent process can fork; the restarted one can only resume.
    const peer = yield* makePeer({}, (spawnIndex) => ({
      agentCapabilities: {
        sessionCapabilities: spawnIndex === 0 ? { resume: {}, fork: {} } : { resume: {} },
      },
    }));
    const session = yield* openAdapterSession(peer, "restart-fork", {
      promptInactivityTimeout: "15 minutes",
    });
    assert.isTrue(session.runtime.providerSession.capabilities.threads.canForkThread);
    yield* session.runtime.startTurn(session.turnInput("default"));
    assert.equal((yield* nextRequest(peer.outgoing)).method, "session/prompt");
    // The silent prompt retires the runtime; the first fork restarts it.
    yield* TestClock.adjust("16 minutes");
    assert.equal((yield* session.nextEvent("turn.terminal")).status, "failed");

    for (const attempt of [1, 2]) {
      const error = yield* session.runtime
        .forkThread({
          sourceProviderThread: session.providerThread,
          targetThreadId: ThreadId.make(`thread:acp-restart-fork-${attempt}`),
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterForkThreadError", `attempt ${attempt}`);
      assert.include(String(error.cause), "session/fork");
    }
    // Neither fork reached the agent: the next request is the turn's own session/resume.
    yield* session.runtime.startTurn(session.turnInput("default")).pipe(Effect.forkChild);
    assert.equal((yield* nextRequest(peer.outgoing)).method, "session/resume");
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("publishes no model switch from a restarted runtime whose resume failed", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer({}, () => ({
      agentCapabilities: { sessionCapabilities: { resume: {} } },
    }));
    const session = yield* openAdapterSession(peer, "restart-model-switch", {
      promptInactivityTimeout: "15 minutes",
    });
    const switchable = () =>
      session.runtime.providerSession.capabilities.sessions.supportsModelSwitchInSession;
    assert.isFalse(switchable());
    yield* session.runtime.startTurn(session.turnInput("default"));
    assert.equal((yield* nextRequest(peer.outgoing)).method, "session/prompt");
    // The silent prompt retires the runtime; the next turn restarts it.
    yield* TestClock.adjust("16 minutes");
    assert.equal((yield* session.nextEvent("turn.terminal")).status, "failed");

    const failedTurn = yield* session.runtime
      .startTurn(session.turnInput("default"))
      .pipe(Effect.flip, Effect.forkChild);
    const failedResume = yield* nextRequest(peer.outgoing);
    assert.equal(failedResume.method, "session/resume");
    // The restarted runtime offers a model before its resume answers, then the resume fails.
    yield* peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "a",
              options: [{ value: "a", name: "A" }],
            },
          ],
        },
      },
    });
    yield* peer.send({
      id: failedResume.id!,
      error: { code: -32603, message: "resume failed" },
    });
    assert.equal((yield* Fiber.join(failedTurn))._tag, "ProviderAdapterTurnStartError");
    assert.isFalse(switchable());

    // The next resume is adopted without a model option, so switching stays unpublished.
    yield* session.runtime.startTurn(session.turnInput("default")).pipe(Effect.forkChild);
    const resume = yield* nextRequest(peer.outgoing);
    assert.equal(resume.method, "session/resume");
    yield* peer.reply(resume.id!, { configOptions: [] });
    const prompt = yield* nextRequest(peer.outgoing);
    assert.equal(prompt.method, "session/prompt");
    yield* peer.reply(prompt.id!, { stopReason: "end_turn" });
    const published: Array<boolean> = [];
    while (true) {
      const event = yield* Queue.take(session.events);
      if (event.type === "provider_session.updated") {
        published.push(event.providerSession.capabilities.sessions.supportsModelSwitchInSession);
      }
      if (event.type === "turn.terminal") break;
    }
    assert.notInclude(published, true);
    assert.isFalse(switchable());
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("keeps model switching a session offered later when the same runtime resets up", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer({}, () => ({
      agentCapabilities: { sessionCapabilities: { resume: {} } },
    }));
    const session = yield* openAdapterSession(peer, "model-switch-upgrade");
    const switchable = () =>
      session.runtime.providerSession.capabilities.sessions.supportsModelSwitchInSession;
    assert.isFalse(switchable());
    yield* peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "a",
              options: [{ value: "a", name: "A" }],
            },
          ],
        },
      },
    });
    yield* session.nextEvent("provider_session.updated");
    assert.isTrue(switchable());

    // The resumed session's setup omits the model option; the runtime still switches models.
    const resumed = yield* session.runtime
      .resumeThread({
        providerThread: {
          ...session.providerThread,
          nativeThreadRef: { ...session.providerThread.nativeThreadRef!, nativeId: "other" },
        },
        modelSelection: session.base.modelSelection,
        runtimePolicy: session.base.runtimePolicy,
      })
      .pipe(Effect.forkChild);
    const resume = yield* nextRequest(peer.outgoing);
    assert.equal(resume.method, "session/resume");
    yield* peer.reply(resume.id!, {});
    yield* Fiber.join(resumed);
    assert.isTrue(switchable());
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("refuses to steer when the agent leaves the policy mode before the steer prompt", () =>
  Effect.gen(function* () {
    const peer = yield* makePeer({
      modes: {
        currentModeId: "default",
        availableModes: ["default", "auto"].map((id) => ({ id, name: id })),
      },
    });
    const modeChanged = yield* Deferred.make<string>();
    const session = yield* openAdapterSession(peer, "steer-escalation", {
      steersWithPrompt: () => true,
      sessionModeForPolicy: () => "default",
      onSessionEvent: (event) =>
        event._tag === "ModeChanged"
          ? Deferred.succeed(modeChanged, event.modeId).pipe(Effect.asVoid)
          : Effect.void,
    });
    const turn = session.turnInput("default");
    yield* session.runtime.startTurn(turn);
    const firstPrompt = yield* nextRequest(peer.outgoing);
    assert.equal(firstPrompt.method, "session/prompt");
    const started = yield* session.nextEvent("provider_turn.updated");

    // Agent escalates out of the policy mode while the turn is active, before a steer is sent.
    yield* peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
      },
    });
    assert.equal(yield* Deferred.await(modeChanged), "auto");

    const error = yield* session.runtime
      .steerTurn({
        threadId: turn.threadId,
        runId: turn.runId,
        providerThread: session.providerThread,
        providerTurnId: started.providerTurn.id,
        message: { ...turn.message, text: "Steer after escalation", attachments: [] },
      })
      .pipe(Effect.flip);
    assert.equal(error._tag, "ProviderAdapterSteerRunError");
    assert.equal((yield* session.nextEvent("turn.terminal")).status, "failed");
    assert.equal(yield* Queue.size(peer.outgoing), 0);
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect(
  "refuses a steer busy retry when the agent leaves the policy mode during the retry wait",
  () =>
    Effect.gen(function* () {
      const peer = yield* makePeer({
        modes: {
          currentModeId: "default",
          availableModes: ["default", "auto"].map((id) => ({ id, name: id })),
        },
      });
      const modeChanged = yield* Deferred.make<string>();
      const session = yield* openAdapterSession(peer, "steer-busy-escalation", {
        steersWithPrompt: () => true,
        sessionModeForPolicy: () => "default",
        onSessionEvent: (event) =>
          event._tag === "ModeChanged"
            ? Deferred.succeed(modeChanged, event.modeId).pipe(Effect.asVoid)
            : Effect.void,
      });
      const turn = session.turnInput("default");
      yield* session.runtime.startTurn(turn);
      const firstPrompt = yield* nextRequest(peer.outgoing);
      assert.equal(firstPrompt.method, "session/prompt");
      const started = yield* session.nextEvent("provider_turn.updated");

      const steerFiber = yield* session.runtime
        .steerTurn({
          threadId: turn.threadId,
          runId: turn.runId,
          providerThread: session.providerThread,
          providerTurnId: started.providerTurn.id,
          message: { ...turn.message, text: "Steer hitting busy", attachments: [] },
        })
        .pipe(Effect.forkChild);
      const steerPrompt = yield* nextRequest(peer.outgoing);
      assert.equal(steerPrompt.method, "session/prompt");
      yield* Fiber.join(steerFiber);

      // Agent rejects the steer as busy, then escalates before the 1s busy retry fires.
      yield* peer.send({
        id: steerPrompt.id!,
        error: { code: -32000, message: "Agent is already processing a prompt" },
      });
      yield* peer.send({
        method: "session/update",
        params: {
          sessionId: "native",
          update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
        },
      });
      assert.equal(yield* Deferred.await(modeChanged), "auto");
      yield* TestClock.adjust("1 second");

      const outcome = yield* Effect.raceFirst(
        session.nextEvent("turn.terminal").pipe(Effect.map((terminal) => terminal.status)),
        nextRequest(peer.outgoing).pipe(Effect.map((request) => request.method)),
      );
      assert.equal(outcome, "failed");
      assert.equal(yield* Queue.size(peer.outgoing), 0);
    }).pipe(Effect.provide(adapterTestLayer)),
);
