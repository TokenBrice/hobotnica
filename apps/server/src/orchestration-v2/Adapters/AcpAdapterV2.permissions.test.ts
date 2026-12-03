// @effect-diagnostics nodeBuiltinImport:off -- serves a local HTTP fixture and reads fixture files
import * as NodeHttp from "node:http";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@hobotnica/contracts";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  AcpProviderCapabilitiesV2,
  acpScopedNativeId,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "@hobotnica/provider-acp/server/adapter";
import {
  makeTurnInput,
  useBundledAcpAgents,
  layerTest,
  bundledMockAgentPath,
  ACP_TEST_DRIVER,
  decodeUnknownJson,
  makeMockRuntime,
  makePromptInactivityHarness,
  rawProtocolMethod,
  rawProtocolRequest,
  runFormElicitation,
  optionValues,
} from "./AcpAdapterV2.testkit.ts";

describe("AcpAdapterV2", () => {
  useBundledAcpAgents();

  it.effect("holds the inactivity timeout while the agent waits on an approval", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
        runtimeMode: "approval-required",
      });
      yield* harness.startTurn(1);
      const pending = Option.getOrThrow(
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending approval");
      }
      // Only the request is left open, so it alone holds the deadline.
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-1",
          status: "completed",
        },
      });
      yield* TestClock.adjust("1 hour");
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* harness.runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        decision: "accept",
      });
      const [approved] = yield* harness.terminals(1);
      assert.equal(approved?.status, "completed");
      assert.lengthOf(harness.natives, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "answers fs requests method-not-found when the flavor does not opt into client fs",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-no-client-fs-",
        });
        const probePath = path.join(workspace, "planted.txt");
        const probeLogPath = path.join(workspace, "fs-probe.jsonl");
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-no-client-fs");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              environment: {
                T3_ACP_CLIENT_FS_PROBE_PATH: probePath,
                T3_ACP_CLIENT_FS_PROBE_LOG_PATH: probeLogPath,
              },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-no-client-fs");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-no-client-fs"),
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
          }),
        );
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const initialize = Option.getOrThrow(
          yield* Stream.fromQueue(protocolEvents).pipe(
            Stream.filter(
              (event) =>
                event.direction === "outgoing" && rawProtocolMethod(event) === "initialize",
            ),
            Stream.runHead,
          ),
        );
        assert.deepInclude(
          (rawProtocolRequest(initialize)?.params as { clientCapabilities?: unknown })
            ?.clientCapabilities,
          { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        );
        const outcomes = (yield* fileSystem.readFileString(probeLogPath))
          .trim()
          .split("\n")
          .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
        assert.deepEqual(outcomes, [
          { method: "fs/write_text_file", errorCode: -32601 },
          { method: "fs/read_text_file", errorCode: -32601 },
        ]);
        assert.isFalse(yield* fileSystem.exists(probePath));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not turn an unknown permission approval into an execute grant", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-unknown-permission-grant");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-unknown-permission-grant");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unknown-permission-grant"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined || createTerminal === undefined) {
        return yield* Effect.die("ACP runtime must register permission and terminal handlers");
      }

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: {
            toolCallId: "unknown-permission-tool",
            title: "Unknown permission kind",
          },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "unknown-permission-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an unknown ACP permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.forkScoped);
      assert.equal((yield* Fiber.join(permissionFiber)).outcome.outcome, "selected");
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("unknown-permission-request");
      yield* Fiber.join(responseFiber);

      const terminalExit = yield* createTerminal(
        {
          sessionId: "mock-session-1",
          command: process.execPath,
          args: ["-e", "process.stdout.write('unexpected')"],
        },
        { requestId: "unknown-permission-terminal", method: "terminal/create" },
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(terminalExit));

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("Stop closes an MCP-over-ACP call stalled on its SSE response", () =>
    Effect.gen(function* () {
      const responseStarted = yield* Deferred.make<void>();
      const responseClosed = yield* Deferred.make<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const server = NodeHttp.createServer((_request, response) => {
                response.on("close", () => Deferred.doneUnsafe(responseClosed, Effect.void));
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
                Deferred.doneUnsafe(responseStarted, Effect.void);
              });
              server.listen(0, "127.0.0.1", () => resolve(server));
            }),
        ),
        (server) =>
          Effect.sync(() => {
            server.closeAllConnections();
            server.close();
          }),
      );
      const address = server.address();
      if (address === null || typeof address === "string") {
        return yield* Effect.die("Expected a TCP address");
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let mcpConnect: Parameters<RuntimeService["handleMcpConnect"]>[0] | undefined;
      let mcpMessage: Parameters<RuntimeService["handleMcpMessage"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-stop-mcp-call");
      const threadId = ThreadId.make("thread-acp-stop-mcp-call");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-stop-mcp-call"),
        threadId,
        providerSessionId: "mcp-session-acp-stop-mcp-call",
        providerInstanceId: instanceId,
        endpoint: `http://127.0.0.1:${address.port}/mcp`,
        authorizationHeader: "Bearer stop-mcp-call-token",
        browserToolsAvailable: false,
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleMcpConnect: (handler) =>
                Effect.sync(() => {
                  mcpConnect = handler;
                }).pipe(Effect.andThen(runtime.handleMcpConnect(handler))),
              handleMcpMessage: (handler) =>
                Effect.sync(() => {
                  mcpMessage = handler;
                }).pipe(Effect.andThen(runtime.handleMcpMessage(handler))),
            }),
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
        clientTerminals: {},
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stop-mcp-call"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (mcpConnect === undefined || mcpMessage === undefined) {
        return yield* Effect.die("ACP runtime must register MCP-over-ACP handlers");
      }
      const { connectionId } = yield* mcpConnect(
        { serverId: "hobotnica:mcp-session-acp-stop-mcp-call" },
        { requestId: "stop-mcp-connect", method: "mcp/connect" },
      );
      const call = yield* mcpMessage(
        { connectionId, method: "tools/call", params: { name: "task_status", arguments: {} } },
        { requestId: "stop-mcp-call", method: "mcp/message" },
      ).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(responseStarted);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        }),
      });
      assert.isTrue(Exit.isFailure(yield* Fiber.join(call)));
      yield* Deferred.await(responseClosed);
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "grants an ID-only execute approval its tracked command",
      kind: "execute",
      granted: true,
    },
    {
      label: "does not grant execution to an ID-only approval of another tool",
      kind: "other",
      granted: false,
    },
    {
      label: "grants an explicit execute approval",
      kind: "execute",
      requestKind: "execute",
      granted: true,
    },
    {
      label: "does not grant execution to an approved mode switch",
      kind: "execute",
      requestKind: "switch_mode",
      granted: false,
    },
    {
      label: "does not grant execution to an approved explicit other tool",
      kind: "other",
      requestKind: "other",
      granted: false,
    },
  ] as const)("$label", ({ kind, granted, ...testCase }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: kind },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-id-only-permission");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-id-only-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-id-only-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined || createTerminal === undefined) {
        return yield* Effect.die("ACP runtime must register permission and terminal handlers");
      }
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        ),
        Stream.runHead,
      );

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: {
            toolCallId: "tracked-tool-call",
            ...("requestKind" in testCase ? { kind: testCase.requestKind } : {}),
          },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "id-only-permission-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      const approvalEvent = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          ),
          Stream.runHead,
        ),
      );
      if (
        approvalEvent.type !== "turn_item.updated" ||
        approvalEvent.turnItem.type !== "approval_request" ||
        approvalEvent.turnItem.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const approval = approvalEvent.turnItem;
      const providerTurnId = approvalEvent.turnItem.providerTurnId;
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: approval.requestId, decision: "accept" })
        .pipe(Effect.forkScoped);
      assert.equal((yield* Fiber.join(permissionFiber)).outcome.outcome, "selected");
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("id-only-permission-request");
      yield* Fiber.join(responseFiber);

      const terminalExit = yield* createTerminal(
        {
          sessionId: "mock-session-1",
          command: process.execPath,
          args: ["-e", ""],
        },
        { requestId: "id-only-permission-terminal", method: "terminal/create" },
      ).pipe(Effect.exit);
      assert.deepEqual(
        {
          prompt: approval.prompt,
          requestKind: approval.requestKind,
          terminalCreated: Exit.isSuccess(terminalExit),
        },
        { prompt: "git status", requestKind: "command", terminalCreated: granted },
      );

      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "answers Always allow with the agent's allow-always option",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: "allow-always",
    },
    {
      label: "answers Always allow with allow-once when the agent offers no allow-always option",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: "allow-once",
    },
    {
      label: "answers Always allow with the agent's option id unchanged when it has spaces",
      options: [
        { optionId: " opaque-choice ", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: " opaque-choice ",
    },
    {
      label: "answers Always allow with a whitespace-only option id instead of cancelling",
      options: [
        { optionId: " ", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: " ",
    },
  ] as const)("$label", ({ options, optionId }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-always-allow");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-always-allow");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-always-allow"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined) {
        return yield* Effect.die("ACP runtime must register a permission handler");
      }

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "always-allow-tool", title: "Run tests", kind: "execute" },
          options,
        },
        { requestId: "always-allow-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          decision: "acceptForSession",
        })
        .pipe(Effect.forkScoped);
      const { outcome } = yield* Fiber.join(permissionFiber);
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("always-allow-request");
      yield* Fiber.join(responseFiber);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
      assert.deepEqual(outcome, { outcome: "selected", optionId });
    }).pipe(Effect.provide(layerTest)),
  );

  const startAutoAcceptEditsTurn = Effect.fn(function* (
    name: string,
    agentEnvironment?: (folders: {
      readonly workspace: string;
      readonly elsewhere: string;
    }) => Readonly<Record<string, string>>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-edit-cwd-" });
    const elsewhere = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-edit-out-" });
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
    let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
    const makeRuntime = makeMockRuntime({
      childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      mockAgentPath: yield* bundledMockAgentPath,
      environment: {
        T3_ACP_HANG_PROMPT_FOREVER: "1",
        ...agentEnvironment?.({ workspace, elsewhere }),
      },
      wrapRuntime: (runtime) => ({
        ...runtime,
        handleRequestPermission: (handler) =>
          Effect.sync(() => {
            requestPermission = handler;
          }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdate = handler;
          }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
      }),
    });
    const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        interruptPromptOnCancel: true,
        makeRuntime: (input) =>
          Effect.sync(() => {
            runtimeInput = input;
          }).pipe(Effect.andThen(makeRuntime(input))),
      },
      selfInvocation: yield* resolveSelfInvocation(),
      clientTerminals: {},
    });
    const threadId = ThreadId.make(`thread-acp-${name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      cwd: workspace,
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const turnFiber = yield* runtime
      .startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      )
      .pipe(Effect.forkScoped);
    const acknowledge = runtimeInput?.onOutgoingResponse;
    if (
      requestPermission === undefined ||
      sessionUpdate === undefined ||
      acknowledge === undefined
    ) {
      return yield* Effect.die("ACP runtime must register its handlers");
    }
    const handleRequestPermission = requestPermission;
    const options = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ] as const;
    /** Sends an edit permission request and returns the fiber waiting on its answer. */
    const requestEdit = (
      toolCallId: string,
      request: { readonly sessionId?: string; readonly target?: string } = {},
    ) =>
      handleRequestPermission(
        {
          sessionId: request.sessionId ?? "mock-session-1",
          toolCall: {
            toolCallId,
            title: "Edit file",
            kind: "edit",
            ...(request.target === undefined ? {} : { locations: [{ path: request.target }] }),
          },
          options,
        },
        { requestId: `${toolCallId}-request`, method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
    /** Declines the approval the adapter raised and ends the turn. */
    const declinePendingAndStop = Effect.fn(function* (
      requestId: string,
      fiber: Effect.Success<ReturnType<typeof requestEdit>>,
    ) {
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "decline" })
        .pipe(Effect.forkScoped);
      const response = yield* Fiber.join(fiber);
      yield* acknowledge(requestId);
      yield* Fiber.join(responseFiber);
      assert.deepEqual(response.outcome, { outcome: "selected", optionId: "reject-once" });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
    });
    return {
      path,
      workspace,
      elsewhere,
      sessionUpdate,
      acknowledge,
      requestEdit,
      declinePendingAndStop,
      runtime,
      providerThread,
      turnFiber,
    };
  });

  it.effect("auto-accepts an edit inside the thread's folder and asks about one outside it", () =>
    Effect.gen(function* () {
      const turn = yield* startAutoAcceptEditsTurn("edit-folder");
      const inside = yield* turn
        .requestEdit("edit-inside", { target: turn.path.join(turn.workspace, "src", "a.ts") })
        .pipe(Effect.flatMap(Fiber.join));
      yield* turn.acknowledge("edit-inside-request");
      assert.deepEqual(inside.outcome, { outcome: "selected", optionId: "allow-once" });

      const outsideFiber = yield* turn.requestEdit("edit-outside", {
        target: turn.path.join(turn.elsewhere, "b.ts"),
      });
      yield* turn.declinePendingAndStop("edit-outside-request", outsideFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "asks about an edit without a path from a session that did not start its tool call",
    () =>
      Effect.gen(function* () {
        const turn = yield* startAutoAcceptEditsTurn("edit-other-session");
        // The first request waits for the turn, so the tool call below lands in it.
        const first = yield* turn
          .requestEdit("edit-first", { target: turn.path.join(turn.workspace, "src", "a.ts") })
          .pipe(Effect.flatMap(Fiber.join));
        yield* turn.acknowledge("edit-first-request");
        assert.deepEqual(first.outcome, { outcome: "selected", optionId: "allow-once" });
        yield* turn.sessionUpdate({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-shared",
            title: "Edit file",
            kind: "edit",
            status: "pending",
            locations: [{ path: turn.path.join(turn.workspace, "src", "b.ts") }],
          },
        });

        // The session that started the tool call may name it by id alone.
        const own = yield* turn.requestEdit("edit-shared").pipe(Effect.flatMap(Fiber.join));
        yield* turn.acknowledge("edit-shared-request");
        assert.deepEqual(own.outcome, { outcome: "selected", optionId: "allow-once" });

        const otherFiber = yield* turn.requestEdit("edit-shared", { sessionId: "mock-session-2" });
        yield* turn.declinePendingAndStop("edit-shared-request", otherFiber);
      }).pipe(Effect.provide(layerTest)),
  );

  const editNamedByIdAsks = (
    name: string,
    updates: (turn: {
      readonly inside: string;
      readonly outside: string;
    }) => ReadonlyArray<Record<string, unknown>>,
  ) =>
    Effect.gen(function* () {
      const turn = yield* startAutoAcceptEditsTurn(name);
      const inside = turn.path.join(turn.workspace, "src", "a.ts");
      // The first request waits for the turn, so the tool call below lands in it.
      const first = yield* turn
        .requestEdit("edit-first", { target: inside })
        .pipe(Effect.flatMap(Fiber.join));
      yield* turn.acknowledge("edit-first-request");
      assert.deepEqual(first.outcome, { outcome: "selected", optionId: "allow-once" });
      for (const update of updates({ inside, outside: turn.path.join(turn.elsewhere, "b.ts") })) {
        yield* turn.sessionUpdate({
          sessionId: "mock-session-1",
          update: { toolCallId: "edit-tracked", ...update },
        } as EffectAcpSchema.SessionNotification);
      }
      const fiber = yield* turn.requestEdit("edit-tracked");
      yield* turn.declinePendingAndStop("edit-tracked-request", fiber);
    }).pipe(Effect.provide(layerTest));

  it.effect(
    "asks about an edit named by id whose tool call named another folder before an update",
    () =>
      editNamedByIdAsks("edit-replaced-path", ({ inside, outside }) => [
        {
          sessionUpdate: "tool_call",
          title: "Edit file",
          kind: "edit",
          status: "pending",
          locations: [{ path: outside }],
        },
        { sessionUpdate: "tool_call_update", locations: [{ path: inside }] },
      ]),
  );

  it.effect("asks about an edit named by id whose tool call left one location blank", () =>
    editNamedByIdAsks("edit-blank-path", ({ inside }) => [
      {
        sessionUpdate: "tool_call",
        title: "Edit file",
        kind: "edit",
        status: "pending",
        locations: [{ path: inside }, { path: " " }],
      },
    ]),
  );

  it.effect("asks about an edit named by id whose content chunk changes another folder", () =>
    editNamedByIdAsks("edit-chunk-path", ({ inside, outside }) => [
      {
        sessionUpdate: "tool_call",
        title: "Edit file",
        kind: "edit",
        status: "pending",
        locations: [{ path: inside }],
      },
      {
        sessionUpdate: "tool_call_content_chunk",
        content: { type: "diff", changes: [{ operation: "modify", path: outside }] },
      },
    ]),
  );

  it.effect("auto-accepts an edit named by id whose updates from the agent were all read", () =>
    Effect.gen(function* () {
      const turn = yield* startAutoAcceptEditsTurn("edit-read-updates", ({ workspace }) => ({
        T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST: JSON.stringify([
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-tracked",
            title: "Edit file",
            kind: "edit",
            status: "pending",
            locations: [{ path: `${workspace}/src/a.ts` }],
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-tracked",
            locations: [{ path: `${workspace}/src/a.ts`, line: 3 }],
          },
        ]),
      }));
      const answerOrRequest = Option.getOrThrow(
        yield* turn.runtime.events.pipe(
          Stream.filter(
            (event) =>
              (event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending") ||
              (event.type === "turn_item.updated" &&
                event.turnItem.nativeItemRef?.nativeId?.includes("edit-answered:") === true),
          ),
          Stream.runHead,
        ),
      );
      if (
        answerOrRequest.type !== "turn_item.updated" ||
        answerOrRequest.turnItem.providerTurnId === null
      ) {
        return assert.fail("The edit became an approval request");
      }
      assert.include(answerOrRequest.turnItem.nativeItemRef?.nativeId, "edit-answered:allow");
      yield* turn.runtime.interruptTurn({
        providerThread: turn.providerThread,
        providerTurnId: answerOrRequest.turnItem.providerTurnId,
      });
      yield* Fiber.join(turn.turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      update: "one location is not a path",
      later: (inside: string) => ({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-tracked",
        locations: [{ path: inside }, { path: 7 }],
      }),
    },
    {
      update: "a line number is not a whole number",
      later: (inside: string) => ({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-tracked",
        locations: [{ path: inside, line: -1 }],
      }),
    },
    {
      update: "tool call id cannot be read",
      later: (inside: string) => ({
        sessionUpdate: "tool_call_update",
        toolCallId: 7,
        locations: [{ path: inside }],
      }),
    },
  ])(
    "asks about an edit named by id after an update the agent sent could not be read: $update",
    ({ later }) =>
      Effect.gen(function* () {
        // The agent process writes these to its output, so they pass through protocol decoding.
        const turn = yield* startAutoAcceptEditsTurn("edit-unread-update", ({ workspace }) => {
          const inside = `${workspace}/src/a.ts`;
          return {
            T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST: JSON.stringify([
              {
                sessionUpdate: "tool_call_update",
                toolCallId: "edit-tracked",
                title: "Edit file",
                kind: "edit",
                status: "pending",
                locations: [{ path: inside }],
              },
              later(inside),
            ]),
          };
        });
        const answerOrRequest = Option.getOrThrow(
          yield* turn.runtime.events.pipe(
            Stream.filter(
              (event) =>
                (event.type === "runtime_request.updated" &&
                  event.runtimeRequest.status === "pending") ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.nativeItemRef?.nativeId?.includes("edit-answered:") === true),
            ),
            Stream.runHead,
          ),
        );
        if (
          answerOrRequest.type !== "runtime_request.updated" ||
          answerOrRequest.runtimeRequest.providerTurnId === null
        ) {
          return assert.fail("The edit was answered without an approval request");
        }
        yield* turn.runtime.respondToRuntimeRequest({
          requestId: answerOrRequest.runtimeRequest.id,
          decision: "decline",
        });
        yield* turn.runtime.interruptTurn({
          providerThread: turn.providerThread,
          providerTurnId: answerOrRequest.runtimeRequest.providerTurnId,
        });
        yield* Fiber.join(turn.turnFiber);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cancels pending permission requests while interrupting an ACP turn", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const releaseCancel = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapCancel: (cancel) => Deferred.await(releaseCancel).pipe(Effect.andThen(cancel)),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cancel-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-cancel-permission"),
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
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );

      const pendingRequest = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pendingRequest.type !== "runtime_request.updated" ||
        pendingRequest.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending ACP permission request with a provider turn");
      }

      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pendingRequest.runtimeRequest.providerTurnId,
        })
        .pipe(Effect.forkScoped);

      const cancelledRequest = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.id === pendingRequest.runtimeRequest.id &&
              event.runtimeRequest.status === "cancelled",
          ),
          Stream.runHead,
        ),
      );
      assert.equal(cancelledRequest.type, "runtime_request.updated");
      yield* Deferred.succeed(releaseCancel, undefined);
      yield* Fiber.join(interruptFiber);
      const terminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(terminal.type, "turn.terminal");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps hard teardown excluded until a permission response is enqueued", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-response-wins-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-response-wins-permission"),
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
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(responseEnqueued);
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pending.runtimeRequest.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(responseFiber.pollUnsafe());
      assert.isUndefined(interruptFiber.pollUnsafe());

      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(responseFiber);
      yield* Fiber.join(interruptFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("asks form fields with their fixed choices and answers in the declared types", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "typed",
        requestedSchema: {
          type: "object",
          properties: {
            color: { type: "string", title: "Color", enum: ["red", "green"] },
            size: {
              type: "string",
              oneOf: [
                { const: "m", title: "Medium" },
                { const: "l", title: "Large" },
              ],
            },
            tags: { type: "array", items: { type: "string", enum: ["a", "b", "c"] } },
            areas: {
              type: "array",
              items: {
                anyOf: [
                  { const: "api", title: "API", description: "Server routes" },
                  { const: "ui", title: "Interface" },
                ],
              },
            },
            confirm: { type: "boolean" },
            count: { type: "integer" },
            ratio: { type: "number" },
            limit: { type: "integer" },
            note: { type: "string", enum: null },
          },
          required: ["color", "tags", "confirm", "count"],
        },
        answer: (asked) => {
          const byId = new Map(asked.map((question) => [question.id, question]));
          return {
            color: optionValues(byId.get("color"))?.[1],
            size: optionValues(byId.get("size"))?.[1],
            tags: ["c", "a", "unknown", "a"],
            areas: optionValues(byId.get("areas"))?.toReversed(),
            confirm: optionValues(byId.get("confirm"))?.[1],
            count: "3",
            ratio: " 0.5 ",
            // Not an integer: omitted, since the field is optional.
            limit: "3.7",
            note: "hi",
            extra: "not in the form",
          };
        },
      });
      assert.deepStrictEqual(
        questions?.map((question) => ({
          id: question.id,
          labels: question.options.map((option) => option.label),
          values: optionValues(question),
          multiSelect: question.multiSelect,
          allowCustomAnswer: question.allowCustomAnswer,
        })),
        [
          {
            id: "color",
            labels: ["red", "green"],
            values: ["red", "green"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          {
            id: "size",
            labels: ["Medium", "Large"],
            values: ["m", "l"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          {
            id: "tags",
            labels: ["a", "b", "c"],
            values: ["a", "b", "c"],
            multiSelect: true,
            allowCustomAnswer: false,
          },
          {
            id: "areas",
            labels: ["API", "Interface"],
            values: ["api", "ui"],
            multiSelect: true,
            allowCustomAnswer: false,
          },
          {
            id: "confirm",
            labels: ["true", "false"],
            values: ["true", "false"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          ...["count", "ratio", "limit", "note"].map((id) => ({
            id,
            labels: [],
            values: [],
            multiSelect: undefined,
            allowCustomAnswer: undefined,
          })),
        ],
      );
      assert.deepStrictEqual(response, {
        action: "accept",
        content: {
          color: "green",
          size: "l",
          tags: ["c", "a"],
          areas: ["ui", "api"],
          confirm: false,
          count: 3,
          ratio: 0.5,
          note: "hi",
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps explicit empty selections and checks selection counts", () =>
    Effect.gen(function* () {
      const items = { type: "string", enum: ["a", "b", "c"] };
      const requestedSchema = {
        type: "object",
        properties: {
          none: { type: "array", items, default: [] },
          all: { type: "array", items, maxItems: 3 },
          optionalNone: { type: "array", items },
          some: { type: "array", items, minItems: 1 },
          tooMany: { type: "array", items, maxItems: 1 },
          single: { type: "array", items },
          unknownOnly: { type: "array", items },
          omitted: { type: "array", items },
        },
        required: ["none", "all", "some"],
      };
      const accepted = yield* runFormElicitation({
        name: "selection-counts",
        requestedSchema,
        answer: () => ({
          none: [],
          all: ["a", "b", "c"],
          optionalNone: [],
          some: ["b"],
          // Optional and not valid selections, so they are left out.
          tooMany: ["a", "b"],
          single: "a",
          unknownOnly: ["z"],
        }),
      });
      assert.deepStrictEqual(accepted.response, {
        action: "accept",
        content: { none: [], all: ["a", "b", "c"], optionalNone: [], some: ["b"] },
      });
      const belowMinimum = yield* runFormElicitation({
        name: "selection-below-minimum",
        requestedSchema,
        answer: () => ({ none: [], all: ["a"], some: [] }),
      });
      assert.deepStrictEqual(belowMinimum.response, { action: "cancel" });
      const requiredOmitted = yield* runFormElicitation({
        name: "selection-required-omitted",
        requestedSchema,
        answer: () => ({ all: ["a"], some: ["a"] }),
      });
      assert.deepStrictEqual(requiredOmitted.response, { action: "cancel" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("answers a field named __proto__ like any other field", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "proto-field",
        requestedSchema: {
          type: "object",
          properties: {
            ["__proto__"]: { type: "string", enum: ["a", "b"] },
            name: { type: "string" },
          },
          required: ["__proto__", "name"],
        },
        answer: () => ({ ["__proto__"]: "b", name: "hi" }),
      });
      assert.deepStrictEqual(
        questions?.map((question) => question.id),
        ["__proto__", "name"],
      );
      assert.deepStrictEqual(response, {
        action: "accept",
        content: { ["__proto__"]: "b", name: "hi" },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("declines a form whose selection counts the client cannot answer, without asking", () =>
    Effect.gen(function* () {
      const items = { type: "string", enum: ["a", "b"] };
      for (const [name, bounds] of [
        ["min-above-max", { minItems: 2, maxItems: 1 }],
        ["min-above-options", { minItems: 3 }],
        ["empty-only", { maxItems: 0 }],
      ] as const) {
        const { questions, response } = yield* runFormElicitation({
          name,
          requestedSchema: {
            type: "object",
            properties: { tags: { type: "array", items, ...bounds } },
          },
          answer: () => assert.fail("an impossible form must not reach the user"),
        });
        assert.isUndefined(questions);
        assert.deepStrictEqual(response, { action: "decline" });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("cancels a form whose required answer does not fit, or that is dismissed", () =>
    Effect.gen(function* () {
      const requestedSchema = {
        type: "object",
        properties: { count: { type: "integer" }, note: { type: "string" } },
        required: ["count"],
      };
      const invalid = yield* runFormElicitation({
        name: "invalid-required",
        requestedSchema,
        answer: () => ({ count: "two", note: "hi" }),
      });
      assert.deepStrictEqual(invalid.response, { action: "cancel" });
      const dismissed = yield* runFormElicitation({
        name: "dismissed",
        requestedSchema,
        answer: () => undefined,
      });
      assert.deepStrictEqual(dismissed.response, { action: "cancel" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("declines a form with a field it cannot ask for, without asking", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "unsupported",
        requestedSchema: {
          type: "object",
          properties: {
            color: { type: "string", enum: ["red"] },
            files: { type: "array", items: { type: "_upload" } },
          },
        },
        answer: () => assert.fail("an unsupported form must not reach the user"),
      });
      assert.isUndefined(questions);
      assert.deepStrictEqual(response, { action: "decline" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("auto-approves tagged MCP elicitations under full-access policy", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-mcp-approval-elicitation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_MCP_TOOL_APPROVAL_ELICITATION: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-mcp-approval-elicitation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-mcp-approval-elicitation"),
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
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );

      assert.isFalse(events.some((event) => event.type === "runtime_request.updated"));
      assert.isTrue(events.some((event) => event.type === "turn.terminal"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("fails a held native response acknowledgement before normal session close", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const responseWritten = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const responseLifecycle: Array<string> = [];
      const responseFailed = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test-normal-close-held-response");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseWritten, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
        testHooks: {
          onNativeResponseLifecycle: (event) =>
            Effect.sync(() => {
              responseLifecycle.push(event.type);
              if (event.type === "failed") Deferred.doneUnsafe(responseFailed, Effect.void);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-normal-close-held-response");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-normal-close-held-response",
          ),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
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
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(responseWritten);

      const closeFiber = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.await(responseFailed);
      const responseExit = yield* Fiber.join(responseFiber);
      if (Exit.isSuccess(responseExit)) {
        assert.fail("normal close must fail a response whose transport acknowledgement is held");
      }
      assert.include(Cause.pretty(responseExit.cause), "ACP session transport closed");
      assert.include(responseLifecycle, "removed");
      assert.include(responseLifecycle, "failed");
      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(closeFiber);
    }).pipe(Effect.provide(layerTest)),
  );
});
