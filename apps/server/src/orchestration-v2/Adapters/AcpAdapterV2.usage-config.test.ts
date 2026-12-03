import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  type ProviderOptionDescriptor,
} from "@hobotnica/contracts";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  acpProviderOptionDescriptors,
} from "@hobotnica/provider-acp/server/sessionConfig";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  AcpProviderCapabilitiesV2,
  acpScopedNativeId,
  makeAcpAdapterV2,
} from "@hobotnica/provider-acp/server/adapter";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
  useBundledAcpAgents,
  layerTest,
  bundledMockAgentPath,
  bundledReplayAgentPath,
  ACP_TEST_DRIVER,
  makeMockRuntime,
  rawProtocolMethod,
  rawProtocolRequest,
  rawProtocolRequestParam,
  rawProtocolPromptTextBlocks,
} from "./AcpAdapterV2.testkit.ts";

describe("AcpAdapterV2", () => {
  useBundledAcpAgents();

  const checkSteeredPromptUsage = ({
    first,
    second,
    expected,
  }: {
    readonly first: boolean;
    readonly second: boolean;
    readonly expected: {
      readonly usageStatus: "partial" | "complete";
      readonly inputTokens: number;
      readonly outputTokens: number;
    };
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-fifo-" });
      const statusPath = path.join(directory, "status.json");
      const instanceId = ProviderInstanceId.make("acp-test-concurrent-prompts");
      const threadId = ThreadId.make("thread-acp-concurrent-prompts");
      const sessionId = "concurrent-session";
      const update = (sessionUpdate: Record<string, unknown>) => ({
        type: "emit_inbound",
        frame: {
          kind: "notification",
          method: "session/update",
          params: { sessionId, update: sessionUpdate },
        },
      });
      // A prompt steer is a second session/prompt while the first still runs, so two
      // same-method client requests are open at once when the first response arrives.
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_TEST_DRIVER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "concurrent-prompts",
          entries: [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { close: {} } },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            update({ sessionUpdate: "session_info_update", title: "before steer" }),
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            // In request order this cancelled response settles the original prompt, which
            // the steer already superseded. Mis-paired onto the steer, it would end the
            // turn as cancelled instead.
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: {
                  stopReason: "cancelled",
                  ...(first ? { usage: { totalTokens: 6, inputTokens: 4, outputTokens: 2 } } : {}),
                },
              },
            },
            update({
              sessionUpdate: "agent_message_chunk",
              messageId: "reply",
              content: { type: "text", text: "after the steer" },
            }),
            update({ sessionUpdate: "session_info_update", title: "steer output" }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: {
                  stopReason: "end_turn",
                  ...(second ? { usage: { totalTokens: 8, inputTokens: 5, outputTokens: 3 } } : {}),
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/close", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/close", result: {} },
            },
          ],
        } as never,
        ACP_TEST_DRIVER,
      );
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          reportsPerTurnPromptUsage: true,
          makeRuntime: makeAcpReplayRuntime({
            transcript,
            statusPath,
            scriptPath: yield* bundledReplayAgentPath,
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            fileSystem,
          }),
          assertComplete: makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: directory,
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-concurrent-prompts"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const until = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
        Effect.gen(function* () {
          const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            seen.push(event);
            if (predicate(event)) return seen;
          }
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
      const started = yield* until(
        (event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.nativeMetadata?.title === "before steer",
      );
      const running = started.findLast((event) => event.type === "provider_turn.updated");
      if (running?.type !== "provider_turn.updated") throw new Error("Missing active turn");
      yield* runtime.steerTurn({
        threadId,
        runId: RunId.make(`run:${threadId}:1`),
        providerThread,
        providerTurnId: running.providerTurn.id,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("steer-concurrent-prompts"),
          text: "steer message",
          attachments: [],
        },
      });
      const terminalEvents = yield* until((event) => event.type === "turn.terminal");
      const completed = terminalEvents.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepEqual(
        completed?.type === "provider_turn.updated"
          ? completed.providerTurn.turnTokenUsage
          : undefined,
        {
          usageScope: "main_agent",
          hasSubagents: false,
          ...expected,
        },
      );
      const terminal = terminalEvents.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "completed");
      assert.isTrue(
        terminalEvents.some(
          (event) =>
            event.type === "message.updated" && event.message.text.includes("after the steer"),
        ),
        "the continued turn's output lands before the steer response settles it",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped);

  it.live.each([
    {
      missing: "first",
      first: false,
      second: true,
      expected: { usageStatus: "partial", inputTokens: 5, outputTokens: 3 },
    },
    {
      missing: "second",
      first: true,
      second: false,
      expected: { usageStatus: "partial", inputTokens: 4, outputTokens: 2 },
    },
    {
      missing: "neither",
      first: true,
      second: true,
      expected: { usageStatus: "complete", inputTokens: 9, outputTokens: 5 },
    },
  ] as const)(
    "pairs steered prompt responses with $missing usage segment missing",
    checkSteeredPromptUsage,
  );

  it.live("retains returned usage when Stop finalizes before the prompt callback", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-prompt-usage-stop");
      const threadId = ThreadId.make("thread-acp-prompt-usage-stop");
      const wireSettled = yield* Deferred.make<void>();
      const releaseCompletion = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        testHooks: {
          afterPromptWireSettled: () =>
            Deferred.succeed(wireSettled, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCompletion)),
            ),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          preserveRuntimeOnSettledInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: () =>
                Effect.succeed({
                  stopReason: "end_turn" as const,
                  usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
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
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-usage-stop"),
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
      yield* Deferred.await(wireSettled);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      const completed = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "interrupted",
      );
      assert.deepEqual(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.turnTokenUsage : null,
        {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 60,
          outputTokens: 15,
        },
      );
      yield* Deferred.succeed(releaseCompletion, undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps usage unavailable for undeclared agents even when they report usage", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-usage-undeclared");
      const threadId = ThreadId.make("thread-acp-usage-undeclared");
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
              prompt: () =>
                Effect.succeed({
                  stopReason: "end_turn" as const,
                  usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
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
        providerSessionId: ProviderSessionId.make("provider-session-acp-usage-undeclared"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      for (const ordinal of [1, 2]) {
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const completed = events.find(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        // Usage semantics are unverified for an undeclared agent, so its
        // counters are never trusted, on any turn.
        assert.deepEqual(
          completed?.type === "provider_turn.updated"
            ? completed.providerTurn.turnTokenUsage
            : null,
          { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false },
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { modeIds: "plain", environment: {}, planModeId: "architect", buildModeId: "ask" },
    {
      modeIds: "Copilot URL",
      environment: { T3_ACP_COPILOT_MODES: "1" },
      planModeId: "https://agentclientprotocol.com/protocol/session-modes#plan",
      buildModeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    },
    {
      // Without a `mode` category, T3 derives no mode state and only the config option switches.
      modeIds: "Copilot URL collaboration_mode",
      environment: { T3_ACP_COPILOT_MODES: "1", T3_ACP_MODE_OPTION_CATEGORY: "collaboration_mode" },
      planModeId: "https://agentclientprotocol.com/protocol/session-modes#plan",
      buildModeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    },
  ])(
    "refreshes ACP prompt instructions and native mode when the interaction mode changes ($modeIds mode ids)",
    ({ environment, planModeId, buildModeId }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-instruction-transitions");
        const threadId = ThreadId.make("thread-acp-instruction-transitions");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-acp-instruction-transitions"),
          threadId,
          providerSessionId: "mcp-session-acp-instruction-transitions",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer instruction-transition-token",
          browserToolsAvailable: false,
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              environment,
            }),
          },
          selfInvocation,
        });
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const defaultPolicy = policy("default");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-transitions"),
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = Effect.fnUntraced(function* (
          ordinal: number,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          messageText: string,
          turnModelSelection: ModelSelection = modelSelection,
        ) {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now,
              ordinal,
              messageText,
              modelSelection: turnModelSelection,
            }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
          const methods: Array<string> = [];
          const modeSets: Array<unknown> = [];
          while (true) {
            const event = yield* Queue.take(protocolEvents);
            if (event.direction !== "outgoing") continue;
            const method = rawProtocolMethod(event);
            if (method === undefined) continue;
            methods.push(method);
            if (
              method === "session/set_config_option" &&
              rawProtocolRequestParam(event, "configId") === "mode"
            ) {
              modeSets.push(rawProtocolRequestParam(event, "value"));
            }
            if (method === "session/prompt") {
              const promptBlocks = rawProtocolPromptTextBlocks(event);
              return {
                methods,
                modeSets,
                prompt: promptBlocks.map((block) => block.text).join("\n"),
                textBlockCount: promptBlocks.length,
              };
            }
          }
        });

        const command = yield* runTurn(0, defaultPolicy, "/compact");
        assert.isTrue(command.prompt.startsWith("/compact"));
        assert.notInclude(command.prompt, "<hobotnica_instructions>");
        assert.equal(command.textBlockCount, 1);
        const whitespaceCommand = yield* runTurn(1, defaultPolicy, "  /repro-skill");
        assert.equal(whitespaceCommand.prompt, "  /repro-skill");
        assert.equal(whitespaceCommand.textBlockCount, 1);
        assert.notInclude(whitespaceCommand.prompt, "<hobotnica_instructions>");
        const firstDefault = yield* runTurn(2, defaultPolicy, "First default request.");
        assert.equal(firstDefault.textBlockCount, 2);
        assert.include(firstDefault.prompt, "Hobotnica interaction mode: Default");
        assert.notInclude(firstDefault.prompt, "## Hobotnica browser");
        assert.include(firstDefault.prompt, "Hobotnica orchestration");
        assert.include(firstDefault.prompt, "<runtime_info>");
        assert.notInclude(
          firstDefault.methods,
          "session/set_config_option",
          "Build should preserve the agent's advertised mode default",
        );
        const secondDefault = yield* runTurn(3, defaultPolicy, "Second default request.");
        assert.equal(secondDefault.prompt, "Second default request.");
        assert.equal(secondDefault.textBlockCount, 1);

        const planPolicy = policy("plan");
        const firstPlan = yield* runTurn(4, planPolicy, "Plan this change.");
        assert.include(firstPlan.prompt, "Hobotnica interaction mode: Plan");
        assert.deepEqual(firstPlan.modeSets, [planModeId]);
        assert.include(
          (yield* runTurn(5, planPolicy, "Continue planning.")).prompt,
          "Continue planning.",
        );
        const restoredBuild = yield* runTurn(6, defaultPolicy, "Implement the change.");
        assert.include(restoredBuild.prompt, "Hobotnica interaction mode: Default");
        assert.deepEqual(
          restoredBuild.modeSets,
          [buildModeId],
          "Build should restore the native mode that T3 temporarily replaced for Plan",
        );
        const switchedModel = yield* runTurn(7, defaultPolicy, "Switch models.", {
          instanceId,
          model: "composer-2",
        });
        assert.equal(switchedModel.textBlockCount, 2);
        assert.include(switchedModel.prompt, "as composer-2");
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("reapplies a selection after a switch away from it failed partway", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-partial-selection-reapply");
      const threadId = ThreadId.make("thread-acp-partial-selection-reapply");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: { T3_ACP_FAIL_SET_MODE_CONFIG_OPTION: "1" },
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const selectionA = { instanceId, model: "composer-2" } as const;
      const selectionB = {
        instanceId,
        model: "composer-2[fast=true]",
        options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: "code" }],
      } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-partial-selection"),
        modelSelection: selectionA,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: selectionA,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const turnInput = (ordinal: number, modelSelection: ModelSelection) =>
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal,
          modelSelection,
        });

      const switchToB = yield* Effect.exit(runtime.startTurn(turnInput(1, selectionB)));
      assert.isTrue(Exit.isFailure(switchToB), "the agent rejected B's mode step");
      yield* Queue.clear(protocolEvents);

      yield* runtime.startTurn(turnInput(2, selectionA));
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      const modelSetsBeforePrompt: Array<unknown> = [];
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction !== "outgoing") continue;
        const method = rawProtocolMethod(event);
        if (method === "session/prompt") break;
        if (
          method === "session/set_config_option" &&
          rawProtocolRequestParam(event, "configId") === "model"
        ) {
          modelSetsBeforePrompt.push(rawProtocolRequestParam(event, "value"));
        }
      }
      assert.deepEqual(
        modelSetsBeforePrompt,
        ["composer-2"],
        "the native model was left on B, so the turn on A must set it back first",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #27646 an agent that leaves its mode itself must not be forced back, but picking
  // the old mode again must reach it, even when a v1 agent reports only the mode update.
  it.live("reports a mode the agent left itself so picking it again is sent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-mode-only-" });
      const statusPath = path.join(directory, "status.json");
      const sessionId = "mode-only-session";
      const modeOption = (currentValue: string) => ({
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue,
        options: [
          { value: "ask", name: "Ask" },
          { value: "architect", name: "Architect" },
        ],
      });
      const setArchitect = [
        {
          type: "expect_outbound" as const,
          frame: {
            kind: "request",
            method: "session/set_config_option",
            params: { sessionId, configId: "mode", value: "architect" },
          },
        },
        {
          type: "emit_inbound" as const,
          frame: {
            kind: "response",
            method: "session/set_config_option",
            result: { configOptions: [modeOption("architect")] },
          },
        },
      ];
      const prompt = (updates: ReadonlyArray<unknown>) => [
        {
          type: "expect_outbound" as const,
          frame: { kind: "request", method: "session/prompt", params: "<any>" },
        },
        ...updates.map((update) => ({
          type: "emit_inbound" as const,
          frame: { kind: "notification", method: "session/update", params: { sessionId, update } },
        })),
        {
          type: "emit_inbound" as const,
          frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
        },
      ];
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_TEST_DRIVER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "mode-only-update",
          entries: [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/new",
                result: { sessionId, configOptions: [modeOption("ask")] },
              },
            },
            ...setArchitect,
            ...prompt([{ sessionUpdate: "current_mode_update", currentModeId: "ask" }]),
            ...prompt([]),
            ...setArchitect,
            ...prompt([]),
          ],
        },
        ACP_TEST_DRIVER,
      );
      const instanceId = ProviderInstanceId.make("acp-test-mode-only");
      const threadId = ThreadId.make("thread-acp-mode-only");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeAcpReplayRuntime({
            transcript,
            statusPath,
            fileSystem,
            scriptPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
            ),
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: directory,
      });
      const architect = {
        instanceId,
        model: "default",
        options: [{ id: "mode", value: "architect" }],
      } as const;
      const ask = { ...architect, options: [{ id: "mode", value: "ask" }] };
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-mode-only"),
        modelSelection: architect,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: architect,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const reported: Array<unknown> = [];
      // The thread follows the agent to ask; only the user's renewed pick sets architect again.
      for (const [ordinal, modelSelection] of [
        [1, architect],
        [2, ask],
        [3, architect],
      ] as const) {
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal,
            modelSelection,
          }),
        );
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "thread_model_selection.updated") {
                reported.push({
                  threadId: event.threadId,
                  instanceId: event.instanceId,
                  changes: event.changes,
                });
              }
            }),
          ),
        );
      }
      assert.deepStrictEqual(reported, [
        { threadId, instanceId, changes: [{ id: "mode", from: "architect", to: "ask" }] },
      ]);
      yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("enables model switching when session/load answers with a model after replay idle", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const lateConfigOptions = yield* Deferred.make<void>();
      let acpRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const publishedConfigurations: Array<ReadonlyArray<EffectAcpSchema.SessionConfigOption>> = [];
      const instanceId = ProviderInstanceId.make("acp-test-late-session-load");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          onSessionConfigurationUpdate: (configOptions) =>
            Effect.sync(() => {
              publishedConfigurations.push(configOptions);
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: {
              T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY: "1",
              T3_ACP_LOAD_SESSION_DELAY_MS: "500",
            },
            sessionLoadReplayIdleGap: "100 millis",
            wrapRuntime: (runtime) => {
              acpRuntime = runtime;
              return {
                ...runtime,
                getEvents: () =>
                  runtime
                    .getEvents()
                    .pipe(
                      Stream.tap((event) =>
                        event._tag === "ConfigOptionsUpdated"
                          ? Deferred.succeed(lateConfigOptions, undefined)
                          : Effect.void,
                      ),
                    ),
              };
            },
          }),
        },
        selfInvocation,
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make("thread-acp-late-session-load"),
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-session-load"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        }),
        initialNativeThreadId: "mock-session-1",
      });

      yield* Deferred.await(lateConfigOptions).pipe(Effect.timeoutOption("5 seconds"));
      yield* acpRuntime!.drainEvents;

      assert.isTrue(
        runtime.providerSession.capabilities.sessions.supportsModelSwitchInSession,
        "model switching stays disabled after the late session/load response offered a model",
      );
      // Registry agents fill their model picker from this callback.
      assert.equal(
        publishedConfigurations.filter((options) =>
          options.some((option) => option.category === "model"),
        ).length,
        1,
        "the late session/load configuration must reach the catalog exactly once",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("applies the thread's model after a late session/load that lands during open", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const adoptionHandled = yield* Deferred.make<void>();
      const adopted = yield* Deferred.make<void>();
      const publishedConfigurations: Array<ReadonlyArray<EffectAcpSchema.SessionConfigOption>> = [];
      let publications = 0;
      let acpRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-late-session-load-selection");
      const threadId = ThreadId.make("thread-acp-late-session-load-selection");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          onSessionEvent: (event) =>
            event._tag === "SessionSetupAdopted"
              ? Deferred.succeed(adoptionHandled, undefined).pipe(Effect.asVoid)
              : Effect.void,
          // Holds openSession's own publication until the adapter has seen the
          // late response, so adoption overlaps session configuration.
          onSessionConfigurationUpdate: (configOptions) =>
            (publications++ === 0 ? Deferred.await(adoptionHandled) : Effect.void).pipe(
              Effect.andThen(Effect.sync(() => publishedConfigurations.push(configOptions))),
              Effect.andThen(
                configOptions.some((option) => option.category === "model")
                  ? Deferred.succeed(adopted, undefined)
                  : Effect.void,
              ),
            ),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: {
              T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY: "1",
              T3_ACP_LOAD_SESSION_DELAY_MS: "500",
            },
            sessionLoadReplayIdleGap: "100 millis",
            wrapRuntime: (runtime) => {
              acpRuntime = runtime;
              return runtime;
            },
          }),
        },
        selfInvocation,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "composer-2" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-load-selection"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: "mock-session-1",
      });
      yield* Deferred.await(adopted).pipe(Effect.timeoutOption("5 seconds"));
      yield* acpRuntime!.drainEvents;
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* Queue.clear(protocolEvents);

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now: yield* DateTime.now,
        }),
      );
      const methods: Array<string> = [];
      while (!methods.includes("session/prompt")) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction !== "outgoing") continue;
        const method = rawProtocolMethod(event);
        if (method !== undefined) methods.push(method);
      }

      assert.include(
        methods,
        "session/set_config_option",
        "the selected model was only applied to the provisional setup, which offered no model",
      );
      assert.isTrue(
        publishedConfigurations.at(-1)?.some((option) => option.category === "model"),
        "the provisional catalog was published over the late session/load one",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // Adoption either reaches the adapter after openSession configured the
  // provisional setup, or before it, so openSession configures the adopted one.
  it.live.each([false, true])(
    "restores the native build mode after a Plan turn that followed a late session/load (adopted before configuration: %s)",
    (adoptedBeforeConfiguration) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const adopted = yield* Deferred.make<void>();
        const adoptionHandled = yield* Deferred.make<void>();
        let holdFirstModeRead = adoptedBeforeConfiguration;
        let acpRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
        const instanceId = ProviderInstanceId.make("acp-test-late-session-load-plan");
        const threadId = ThreadId.make("thread-acp-late-session-load-plan");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            onSessionEvent: (event) =>
              event._tag === "SessionSetupAdopted"
                ? Deferred.succeed(adoptionHandled, undefined).pipe(Effect.asVoid)
                : Effect.void,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              environment: {
                T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY: "1",
                T3_ACP_LOAD_SESSION_DELAY_MS: "500",
              },
              sessionLoadReplayIdleGap: "100 millis",
              wrapRuntime: (runtime) => {
                acpRuntime = runtime;
                return {
                  ...runtime,
                  getModeState: Effect.suspend(() => {
                    if (!holdFirstModeRead) return runtime.getModeState;
                    holdFirstModeRead = false;
                    return Deferred.await(adoptionHandled).pipe(
                      Effect.andThen(runtime.getModeState),
                    );
                  }),
                  getEvents: () =>
                    runtime
                      .getEvents()
                      .pipe(
                        Stream.tap((event) =>
                          event._tag === "SessionSetupAdopted"
                            ? Deferred.succeed(adopted, undefined)
                            : Effect.void,
                        ),
                      ),
                };
              },
            }),
          },
          selfInvocation,
        });
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const planPolicy = policy("plan");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-late-load-plan"),
          modelSelection,
          runtimePolicy: planPolicy,
          initialNativeThreadId: "mock-session-1",
        });
        yield* Deferred.await(adopted).pipe(Effect.timeoutOption("5 seconds"));
        yield* acpRuntime!.drainEvents;
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: planPolicy,
        });
        yield* Queue.clear(protocolEvents);
        const now = yield* DateTime.now;
        const runTurn = Effect.fnUntraced(function* (
          ordinal: number,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        ) {
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
          const modeValues: Array<unknown> = [];
          while (true) {
            const event = yield* Queue.take(protocolEvents);
            if (event.direction !== "outgoing") continue;
            const request = rawProtocolRequest(event);
            if (request?.method === "session/prompt") return modeValues;
            if (request?.method === "session/set_config_option") {
              modeValues.push((request.params as { readonly value?: unknown }).value);
            }
          }
        });

        // Configured against the adopted setup, openSession already switched to Plan.
        assert.deepEqual(
          yield* runTurn(0, planPolicy),
          adoptedBeforeConfiguration ? [] : ["architect"],
        );
        assert.deepEqual(
          yield* runTurn(1, policy("default")),
          ["ask"],
          "Build must restore the mode the late session/load reported, not the provisional setup's",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps an agent's empty-valued default choice selectable", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      let agentDescriptor: ProviderOptionDescriptor | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_EMPTY_DEFAULT_AGENT_OPTION: "1" },
            protocolEvents,
          }),
          onSessionConfigurationUpdate: (configOptions, modeState) =>
            Effect.sync(() => {
              agentDescriptor = acpProviderOptionDescriptors({ configOptions, modeState }).find(
                (descriptor) => descriptor.id === "agent",
              );
            }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-default-agent");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const customAgentSelection = {
        instanceId,
        model: "default",
        options: [{ id: "agent", value: "example" }],
      } satisfies ModelSelection;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-default-agent"),
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      assert.deepEqual(agentDescriptor, {
        id: "agent",
        label: "Agent",
        type: "select",
        options: [
          { id: ACP_EMPTY_OPTION_VALUE, label: "Copilot" },
          { id: "example", label: "example" },
        ],
        currentValue: "example",
      });

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection: {
            instanceId,
            model: "default",
            options: [{ id: "agent", value: ACP_EMPTY_OPTION_VALUE }],
          },
          now: yield* DateTime.now,
        }),
      );
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      assert.equal(
        agentDescriptor?.type === "select" ? agentDescriptor.currentValue : undefined,
        ACP_EMPTY_OPTION_VALUE,
      );
      const sentAgentValues = Array.from(yield* Queue.takeAll(protocolEvents))
        .filter(
          (event) =>
            event.direction === "outgoing" &&
            rawProtocolMethod(event) === "session/set_config_option" &&
            rawProtocolRequestParam(event, "configId") === "agent",
        )
        .map((event) => rawProtocolRequestParam(event, "value"));
      assert.deepEqual(sentAgentValues, ["example", ""]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("persists context usage the agent reports after its prompt settles", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptStarted = yield* Deferred.make<void>();
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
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
      });
      const threadId = ThreadId.make("thread-acp-late-usage");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-usage"),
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
      yield* runtime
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
      yield* Deferred.await(promptStarted);
      const update = (update: EffectAcpSchema.SessionUpdate) =>
        sessionUpdateHandler!({ sessionId: "mock-session-1", update });
      yield* update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "OK" },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      while ((yield* Queue.take(events)).type !== "turn.terminal");

      // Kimi Code 2.6.2 sends its usage_update just after answering session/prompt.
      yield* update({ sessionUpdate: "usage_update", used: 13101, size: 1048576 });
      let late: ProviderAdapter.ProviderAdapterV2Event;
      do late = yield* Queue.take(events);
      while (late.type !== "provider_thread.updated");
      assert.deepInclude(late.providerThread.contextUsage, { usedTokens: 13101 });
      // With no run left to receive it, only a session-scoped update reaches the projection.
      assert.isTrue(late.sessionScoped);
      // It is written straight to the projection, so it must not revive the settled turn.
      assert.equal(late.providerThread.status, "idle");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});
