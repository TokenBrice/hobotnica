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
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "./adapter.ts";

const makePeer = Effect.fnUntraced(function* (sessionSetup: object = {}) {
  const outgoing = yield* Queue.unbounded<{ readonly method: string; readonly id?: number }>();
  const incoming = yield* Queue.unbounded<Uint8Array>();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const send = (frame: object) =>
    Queue.offer(incoming, encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`));
  const reply = (id: number, result: unknown) => send({ id, result });
  const killed = yield* Deferred.make<void>();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected a standard command");
      assert.equal(command.options.forceKillAfter, "1 second");
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        exitCode: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((bytes: Uint8Array) => {
          const frame = JSON.parse(decoder.decode(bytes)) as {
            readonly method: string;
            readonly id?: number;
          };
          if (frame.id !== undefined) {
            if (frame.method === "initialize") return reply(frame.id, { protocolVersion: 2 });
            if (frame.method === "session/new") {
              return reply(frame.id, { ...sessionSetup, sessionId: "native" });
            }
          }
          return Queue.offer(outgoing, frame);
        }),
        stdout: Stream.fromQueue(incoming),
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
