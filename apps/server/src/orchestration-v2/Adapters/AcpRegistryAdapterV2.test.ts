import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunAttemptId,
  RunId,
  type ModelSelection,
  ProviderInstanceId,
  type RuntimeMode,
  ProviderSessionId,
  ThreadId,
} from "@hobotnica/contracts";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import * as ServerSettings from "../../serverSettings.ts";
import type { AcpRegistryLiveConfiguration } from "@hobotnica/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@hobotnica/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@hobotnica/provider-acp-registry/settings";
import * as AcpRegistryRuntimeCoordinator from "@hobotnica/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import { ACP_SESSION_MODE_OPTION_ID } from "@hobotnica/provider-acp/server/sessionConfig";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  bundledMockAgentPath,
  bundledReplayAgentPath,
  toMockAgentEnv,
  type AcpMockAgentOptions,
} from "../../testUtils/bundledAcpAgents.ts";
import {
  acpProcessFailure,
  type AcpAdapterV2RuntimeInput,
} from "@hobotnica/provider-acp/server/adapter";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  openAcpTestSession,
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  ACP_REGISTRY_PROVIDER,
  makeAcpRegistryAdapterV2,
  acpRegistryPromptFailure,
  acpRegistryProbeResult,
  resolveAcpRegistryProcessEnvironment,
} from "@hobotnica/provider-acp-registry/testing";
import { threadFixture } from "../testkit/OrchestrationBuilders.ts";
import { GLM_PRODUCTION_FAILURES } from "../testkit/glmFailureFixtures.ts";
import { layerNodePlatform } from "../../testUtils/layers.ts";

const decodeAcpRegistryAdapterSettings = Schema.decodeUnknownEffect(AcpRegistrySettings);

const layerHost = TestProviderHost.layer().pipe(Layer.provide(layerNodePlatform));

const layerInjectedRuntimeCatalog = Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
  resolve: () => Effect.die("the runtime is injected"),
});

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
  ServerSettings.layerTest(),
);

const LOCAL_SESSION = "glm-session";

const localFrames = {
  open: [
    { type: "expect_outbound", frame: { kind: "request", method: "initialize", params: "<any>" } },
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "initialize",
        result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
      },
    },
    { type: "expect_outbound", frame: { kind: "request", method: "session/new", params: "<any>" } },
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "session/new",
        // glm-acp-agent always advertises its permission modes, starting in `default`.
        result: {
          sessionId: LOCAL_SESSION,
          modes: {
            currentModeId: "default",
            availableModes: ["default", "accept_edits", "bypass_permissions"].map((id) => ({
              id,
              name: id,
            })),
          },
        },
      },
    },
  ],
  closeRequest: {
    type: "expect_outbound",
    frame: {
      kind: "request",
      method: "session/close",
      params: { sessionId: LOCAL_SESSION },
    },
  },
  closed: {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/close", result: {} },
  },
};

const openLocalReplaySession = Effect.fn("openLocalReplaySession")(function* (
  entries: ReadonlyArray<unknown>,
  settingsInput: Record<string, unknown>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-lifecycle-" });
  const scriptPath = yield* bundledReplayAgentPath;
  const transcript = yield* decodeAcpReplayTranscript(
    {
      provider: ACP_REGISTRY_PROVIDER,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: "local-glm-lifecycle",
      entries: entries as never,
    },
    ACP_REGISTRY_PROVIDER,
  );
  const replayRuntime = makeAcpReplayRuntime({
    transcript,
    statusPath: path.join(replayDir, "local-glm-lifecycle.json"),
    scriptPath,
    childProcessSpawner,
    fileSystem,
  });
  const instanceId = ProviderInstanceId.make("glm-lifecycle");
  const adapter = yield* makeAcpRegistryAdapterV2({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings: yield* decodeAcpRegistryAdapterSettings(settingsInput),
    environment: {},
    makeRuntime: replayRuntime,
  }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
  const threadId = ThreadId.make("thread-glm-lifecycle");
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const { runtime, providerThread, runtimePolicy, modelSelection } = yield* openAcpTestSession(
    adapter,
    {
      threadId,
      providerSessionId: ProviderSessionId.make("session-glm-lifecycle"),
      runtimeMode: "approval-required",
      cwd: replayDir,
      events,
    },
  );
  const now = yield* DateTime.now;
  const turnInput = (ordinal: number): ProviderAdapter.ProviderAdapterV2TurnInput => ({
    appThread: threadFixture({
      id: threadId,
      projectId: ProjectId.make("project-glm-lifecycle"),
      title: "GLM ACP",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "approval-required",
      activeProviderThreadId: providerThread.id,
      createdAt: now,
    }),
    threadId,
    runId: RunId.make(`run-glm-lifecycle-${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt-glm-lifecycle-${ordinal}`),
    rootNodeId: NodeId.make(`node-glm-lifecycle-${ordinal}`),
    providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-glm-lifecycle-${ordinal}`),
      text: "test prompt",
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  });
  const until = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    });
  return {
    runtime,
    providerThread,
    turnInput,
    until,
  };
});

describe("AcpRegistryAdapterV2", () => {
  it("preserves and sanitizes structured ACP errors without exposing arbitrary defects", () => {
    const requestError = new EffectAcpErrors.AcpRequestError({
      code: -31001,
      errorMessage: "Rate limit exceeded for agent.",
    });
    assert.deepEqual(acpRegistryPromptFailure(requestError), {
      class: "provider_error",
      message: requestError.errorMessage,
      code: "-31001",
      retryable: null,
    });
    assert.equal(
      acpRegistryPromptFailure(new Error("private defect")).message,
      "Provider turn failed.",
    );
    const exited = new EffectAcpErrors.AcpProcessExitedError({ code: 1 });
    assert.deepEqual(acpRegistryPromptFailure(exited), acpProcessFailure(exited));
    assert.equal(acpRegistryPromptFailure(exited).class, "transport_error");
    const rejected = acpRegistryPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Request rejected. api_key=private-key https://example.test/?token=secret",
      }),
    );
    assert.include(rejected.message, "Request rejected.");
    assert.notInclude(rejected.message, "private-key");
    assert.notInclude(rejected.message, "token=secret");
  });

  describe("JSON-RPC Internal error with the agent's error in data", () => {
    const internalError = (data: unknown) =>
      new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "Internal error", data });

    it("surfaces a 429 as a retryable provider error for any agent", () => {
      const expected = {
        class: "provider_error" as const,
        message: "429 Rate limit reached for requests",
        code: "429",
        retryable: true,
      };
      const cause = internalError({ details: "429 Rate limit reached for requests" });
      assert.deepEqual(acpRegistryPromptFailure(cause), expected);
      assert.deepEqual(acpRegistryPromptFailure(cause, { glm: true }), expected);
    });

    it("keeps the JSON-RPC code when the data carries no recognised status", () => {
      assert.deepEqual(acpRegistryPromptFailure(internalError({ details: "socket hang up" })), {
        class: "provider_error",
        message: "socket hang up",
        code: "-32603",
        retryable: null,
      });
      assert.deepEqual(acpRegistryPromptFailure(internalError(undefined)), {
        class: "provider_error",
        message: "Internal error",
        code: "-32603",
        retryable: null,
      });
    });

    it("marks an exhausted GLM quota window as a usage limit", () => {
      const zoneless = acpRegistryPromptFailure(
        internalError({
          details:
            "429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-05 18:13:41",
        }),
        { glm: true },
      );
      assert.equal(zoneless.class, "usage_limit");
      assert.equal(zoneless.code, "429");
      assert.isFalse(zoneless.retryable);
      // A 5-hour reset time without a zone is the plan's own clock, UTC+8.
      assert.equal(zoneless.resetAt, "2026-12-05T10:13:41.000Z");

      const zoned = acpRegistryPromptFailure(
        internalError({
          details:
            '429 {"code":"1308","message":"Usage limit reached. Resets at 2026-12-05T10:13:41Z"}',
        }),
        { glm: true },
      );
      assert.equal(zoned.class, "usage_limit");
      assert.equal(zoned.code, "1308");
      assert.isFalse(zoned.retryable);
      assert.equal(zoned.resetAt, "2026-12-05T10:13:41.000Z");
    });

    it("classifies GLM auth, context overflow and upstream failures", () => {
      const classify = (details: string) => {
        const failure = acpRegistryPromptFailure(internalError({ details }), { glm: true });
        return [failure.class, failure.code, failure.retryable];
      };
      assert.deepEqual(classify("401 Invalid API key"), ["permission_error", "401", false]);
      assert.deepEqual(classify("No API key found. Set the Z_AI_API_KEY environment variable."), [
        "permission_error",
        "-32603",
        false,
      ]);
      assert.deepEqual(classify("Context too large (1261)"), ["validation_error", "1261", false]);
      assert.deepEqual(classify("503 Service Unavailable"), ["transport_error", "503", true]);
      assert.deepEqual(
        classify("ModelStreamIdleTimeoutError: No provider stream data for 300000ms"),
        ["transport_error", "stream_idle_timeout", true],
      );
    });

    it("classifies a status in data for any agent only behind the generic message", () => {
      assert.deepEqual(acpRegistryPromptFailure(internalError("401 Unauthorized")), {
        class: "permission_error",
        message: "401 Unauthorized",
        code: "401",
        retryable: false,
      });
      const specific = new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Agent crashed",
        data: { details: "401 Unauthorized" },
      });
      assert.deepEqual(acpRegistryPromptFailure(specific), {
        class: "provider_error",
        message: "Agent crashed",
        code: "-32603",
        retryable: null,
      });
    });

    it("reads GLM's quota code from data behind a specific 429 message", () => {
      const failure = acpRegistryPromptFailure(
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: "429 Too Many Requests",
          data: { details: '{"error":{"code":"1308","message":"Usage limit reached"}}' },
        }),
        { glm: true },
      );
      assert.deepEqual(failure, {
        class: "usage_limit",
        message: "429 Too Many Requests",
        code: "1308",
        retryable: false,
      });
    });

    it("redacts a literal secret before cutting oversized error data", () => {
      const secret = "glm-key.0123456789abcdefTAIL";
      // Blank padding is trimmed after the cut, so a cut secret would lead the message.
      const failure = acpRegistryPromptFailure(
        internalError({ details: `${" ".repeat(65_536 - 12)}${secret} after` }),
        { glm: true, sensitiveValues: [secret] },
      );
      assert.notInclude(failure.message, "glm-key");
      assert.notInclude(failure.message, "0123456789");
      assert.notInclude(failure.message, "TAIL");
      assert.equal(failure.message, "[redacted] after");
    });

    it("scrubs a literal secret the agent echoed into the error data", () => {
      const secret = "glm-key.0123456789abcdef";
      const failure = acpRegistryPromptFailure(
        internalError({ details: `401 Unauthorized for key ${secret}` }),
        { glm: true, sensitiveValues: [secret] },
      );
      assert.equal(failure.class, "permission_error");
      assert.include(failure.message, "[redacted]");
      assert.notInclude(failure.message, secret);
    });
  });

  describe("the agent's own pickers", () => {
    type Frame = Record<string, unknown>;
    const outbound = (method: string, params: unknown = "<any>"): Frame => ({
      type: "expect_outbound",
      frame: { kind: "request", method, params },
    });
    const answer = (method: string, result: unknown): Frame => ({
      type: "emit_inbound",
      frame: { kind: "response", method, result },
    });
    const permissionModeOption = (currentValue: string) => ({
      id: "permission-mode",
      name: "Permission mode",
      category: "mode",
      type: "select",
      currentValue,
      options: ["ask", "auto"].map((value) => ({ value, name: value })),
    });

    const openWithStoredPicks = Effect.fn("openWithStoredPicks")(function* (input: {
      readonly setup: unknown;
      readonly pickFrames: ReadonlyArray<Frame>;
      readonly customModels?: ReadonlyArray<string>;
      readonly storedModel?: string;
      readonly storedModePick?: string;
      readonly turnModels?: ReadonlyArray<string>;
      readonly rejectedModel?: string;
      readonly storedOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
      readonly failsConfiguration?: boolean;
      readonly liveConfiguration?: AcpRegistryLiveConfiguration;
      readonly commandPath?: string;
      readonly runtimeMode?: RuntimeMode;
      /** Each turn's interaction mode, by turn index; turns default to build. */
      readonly turnInteractionModes?: ReadonlyArray<"default" | "plan">;
      /** Opens by loading this native session instead of creating one. */
      readonly resumeSessionId?: string;
      /** Instance config as saved, in place of the default local test agent's. */
      readonly config?: Record<string, unknown>;
      readonly instanceId?: ProviderInstanceId;
      /**
       * The instance's resolved environment. When set, the agent spawns through the
       * adapter's own catalog path, so this environment reaches the replay process.
       */
      readonly environment?: NodeJS.ProcessEnv;
      readonly sensitiveValues?: ReadonlyArray<string>;
    }) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Scope release gives the replay agent at most a second to exit, so the status
      // read below waits for the agent itself instead of racing its last write.
      const agentExits: Array<Effect.Effect<void>> = [];
      const spawnEnvironments: Array<Record<string, unknown> | undefined> = [];
      const childProcessSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (command._tag === "StandardCommand") spawnEnvironments.push(command.options.env);
        }).pipe(
          Effect.andThen(spawner.spawn(command)),
          Effect.tap((handle) =>
            Effect.sync(() => agentExits.push(Effect.ignore(handle.exitCode))),
          ),
        ),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replayDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-stored-picks-",
      });
      const statusPath = path.join(replayDir, "status.json");
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_REGISTRY_PROVIDER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "stored-picks",
          entries: [
            outbound("initialize"),
            answer("initialize", {
              protocolVersion: 1,
              agentCapabilities: { loadSession: input.resumeSessionId !== undefined },
              authMethods: [{ id: "test", name: "Test" }],
            }),
            ...(input.resumeSessionId === undefined
              ? [
                  outbound("session/new"),
                  answer("session/new", { sessionId: "agent-session", ...(input.setup as object) }),
                ]
              : [outbound("session/load"), answer("session/load", input.setup)]),
            ...input.pickFrames,
          ] as never,
        },
        ACP_REGISTRY_PROVIDER,
      );
      const instanceId = input.instanceId ?? ProviderInstanceId.make("acp-registry-stored-picks");
      let published: AcpRegistryLiveConfiguration | undefined;
      const scriptPath = yield* bundledReplayAgentPath;
      const environment = input.environment;
      let catalogLayer = layerInjectedRuntimeCatalog;
      if (environment !== undefined) {
        const transcriptPath = `${statusPath}.transcript.json`;
        yield* fileSystem.writeFileString(transcriptPath, JSON.stringify(transcript));
        // Resolves like the local catalog: the instance environment becomes the spawn env.
        catalogLayer = Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
          resolve: (_settings, cwd, resolvedEnvironment) =>
            Effect.succeed({
              spawn: {
                command: process.execPath,
                args: [scriptPath],
                cwd,
                env: {
                  ...process.env,
                  ...resolvedEnvironment,
                  T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
                  T3_ACP_REPLAY_STATUS_PATH: statusPath,
                  T3_ACP_REPLAY_WORKSPACE: cwd,
                },
              },
            }),
        });
      }
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings: yield* decodeAcpRegistryAdapterSettings(
          input.config ?? {
            source: "local",
            commandPath: input.commandPath ?? "/opt/acp/bin/acp-agent",
            authMethodId: "test",
            customModels: input.customModels ?? [],
          },
        ),
        environment: environment ?? {},
        ...(input.sensitiveValues === undefined ? {} : { sensitiveValues: input.sensitiveValues }),
        ...(environment !== undefined
          ? {}
          : {
              makeRuntime: makeAcpReplayRuntime({
                customModels: input.customModels,
                transcript,
                statusPath,
                scriptPath,
                childProcessSpawner,
                fileSystem,
              }),
            }),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        Effect.provide(
          Layer.mergeAll(
            catalogLayer,
            Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
              withForegroundStartup: (_startupKey, effect) => effect,
              getLiveConfiguration: () =>
                Effect.sync(() => Option.fromUndefinedOr(published ?? input.liveConfiguration)),
              publishLiveConfiguration: (_instanceId, configuration) =>
                Effect.sync(() => {
                  published = configuration;
                }),
              awaitRateLimitCooldown: () => Effect.void,
              recordRateLimit: () => Effect.void,
              clearRateLimit: () => Effect.void,
              rateLimitEpoch: () => Effect.succeed(0),
            }),
          ),
        ),
      );
      const threadId = ThreadId.make("thread-acp-registry-stored-picks");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: input.runtimeMode ?? "approval-required",
        interactionMode: "default",
        cwd: replayDir,
      });
      const stored: ModelSelection = {
        instanceId,
        model: input.storedModel ?? "default",
        ...(input.storedModePick === undefined
          ? {}
          : { options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: input.storedModePick }] }),
        ...(input.storedOptions === undefined ? {} : { options: input.storedOptions }),
      };
      const configurations: Array<AcpRegistryLiveConfiguration | undefined> = [];
      const opened: { providerInstanceId?: string; nativeThreadId?: string | null | undefined } =
        {};
      yield* Effect.gen(function* () {
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-stored-picks"),
          modelSelection: stored,
          runtimePolicy,
          ...(input.resumeSessionId === undefined
            ? {}
            : { initialNativeThreadId: input.resumeSessionId }),
        });
        configurations.push(published);
        opened.providerInstanceId = runtime.providerSession.providerInstanceId;
        if (input.resumeSessionId !== undefined) {
          const resumed = yield* runtime.ensureThread({
            threadId,
            modelSelection: stored,
            runtimePolicy,
          });
          opened.nativeThreadId = resumed.nativeThreadRef?.nativeId;
        }
        if (input.turnModels === undefined) return;
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: stored,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        let current = stored;
        for (const [index, model] of input.turnModels.entries()) {
          const target: ModelSelection = { instanceId, model };
          const plan = yield* adapter.planSelectionTransition({
            current,
            target,
            sessionCapabilities: runtime.providerSession.capabilities,
          });
          assert.equal(plan.type, "apply_on_next_turn");
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                ...runtimePolicy,
                interactionMode: input.turnInteractionModes?.[index] ?? "default",
              }),
              now,
              ordinal: index + 1,
              modelSelection: target,
            }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "turn.terminal") {
                  assert.equal(event.status, "completed", event.failure?.message);
                }
              }),
            ),
          );
          configurations.push(published);
          current = target;
        }
      }).pipe(
        Effect.match({
          onFailure: (error) => {
            if (input.failsConfiguration === true) return;
            assert.isDefined(input.rejectedModel);
            assert.equal(
              makeProviderFailure({ cause: error }).message,
              `The agent did not accept the model "${input.rejectedModel}". Choose another model for this provider, then retry.`,
            );
          },
          onSuccess: () => {
            assert.isUndefined(input.rejectedModel);
            assert.notEqual(input.failsConfiguration, true, "configuration should have failed");
          },
        }),
        Effect.scoped,
      );
      yield* Effect.all(agentExits, { discard: true });
      yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
      return {
        configurations,
        ...opened,
        maxConcurrentDelegatedSessions: adapter.maxConcurrentDelegatedSessions,
        spawnEnvironments,
      };
    });

    it.effect("switches an agent that only advertises modes with session/set_mode", () =>
      openWithStoredPicks({
        setup: {
          modes: {
            currentModeId: "default",
            availableModes: ["default", "autoEdit"].map((id) => ({ id, name: id })),
          },
        },
        pickFrames: [
          outbound("session/set_mode", { sessionId: "agent-session", modeId: "autoEdit" }),
          answer("session/set_mode", {}),
        ],
        storedModePick: "autoEdit",
      }).pipe(Effect.provide(layerTest)),
    );

    it.effect("switches a mode config option under its own id", () =>
      openWithStoredPicks({
        setup: { configOptions: [permissionModeOption("ask")] },
        pickFrames: [
          outbound("session/set_config_option", {
            sessionId: "agent-session",
            configId: "permission-mode",
            value: "auto",
          }),
          answer("session/set_config_option", { configOptions: [permissionModeOption("auto")] }),
        ],
        storedModePick: "auto",
      }).pipe(Effect.provide(layerTest)),
    );

    describe("GLM, whose permission modes Hobotnica owns", () => {
      const GLM_COMMAND = "/opt/glm/bin/glm-acp-agent";
      const glmModes = ["default", "accept_edits", "bypass_permissions"];
      const glmSetup = (mode: string) => ({
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: mode,
            options: glmModes.map((value) => ({ value, name: value })),
          },
        ],
        modes: {
          currentModeId: mode,
          availableModes: glmModes.map((id) => ({ id, name: id })),
        },
      });
      const resetToDefault = (sessionId: string): ReadonlyArray<Frame> => [
        outbound("session/set_config_option", { sessionId, configId: "mode", value: "default" }),
        answer("session/set_config_option", { configOptions: glmSetup("default").configOptions }),
      ];
      const escalatingPicks = [
        { id: "mode", value: "bypass_permissions" },
        { id: ACP_SESSION_MODE_OPTION_ID, value: "accept_edits" },
      ];

      it.effect("never forwards a stored bypass pick to an approval-required thread", () =>
        openWithStoredPicks({
          commandPath: GLM_COMMAND,
          setup: glmSetup("default"),
          pickFrames: [],
          storedOptions: escalatingPicks,
        }).pipe(Effect.provide(layerTest)),
      );

      it.effect.each(["approval-required", "auto-accept-edits", "auto", "full-access"] as const)(
        "keeps the agent in its default mode under %s",
        (runtimeMode) =>
          openWithStoredPicks({
            commandPath: GLM_COMMAND,
            runtimeMode,
            setup: glmSetup("accept_edits"),
            pickFrames: resetToDefault("agent-session"),
            storedOptions: escalatingPicks,
          }).pipe(Effect.provide(layerTest)),
      );

      it.effect("resets an agent that advertises only modes with session/set_mode", () =>
        openWithStoredPicks({
          commandPath: GLM_COMMAND,
          runtimeMode: "full-access",
          setup: { modes: glmSetup("bypass_permissions").modes },
          pickFrames: [
            outbound("session/set_mode", { sessionId: "agent-session", modeId: "default" }),
            answer("session/set_mode", {}),
          ],
          storedOptions: escalatingPicks,
        }).pipe(Effect.provide(layerTest)),
      );

      it.effect.each(["bypass_permissions", "accept_edits"])(
        "resets a resumed session left in %s and keeps its identity",
        (mode) =>
          Effect.gen(function* () {
            const resumed = yield* openWithStoredPicks({
              commandPath: GLM_COMMAND,
              runtimeMode: "full-access",
              resumeSessionId: "glm-persisted-session",
              setup: glmSetup(mode),
              pickFrames: resetToDefault("glm-persisted-session"),
              storedOptions: escalatingPicks,
            });
            assert.equal(resumed.providerInstanceId, "acp-registry-stored-picks");
            assert.equal(resumed.nativeThreadId, "glm-persisted-session");
          }).pipe(Effect.provide(layerTest)),
      );

      it.effect(
        "resumes a v0.3.3 GLM session once enabled, in default mode with its key bridged",
        () =>
          Effect.gen(function* () {
            // v0.3.3 saved GLM without a delegated-session cap, keyed by the legacy name.
            const legacyConfig = { source: "local", commandPath: GLM_COMMAND };
            const settings = {
              ...(yield* decodeAcpRegistryAdapterSettings(legacyConfig)),
              enabled: true,
            };
            const key = "0123456789abcdef.LegacyKey4321";
            const { environment, sensitiveValues } = yield* resolveAcpRegistryProcessEnvironment({
              settings,
              instanceEnvironment: [{ name: "ZAI_API_KEY", value: key, sensitive: true }],
              hostEnvironment: {},
            });
            assert.include(sensitiveValues, key);

            // The same adapter resumes the stored session, resets its mode, and spawns with the key.
            const resumed = yield* openWithStoredPicks({
              config: legacyConfig,
              instanceId: ProviderInstanceId.make("glm-acp"),
              environment,
              sensitiveValues,
              runtimeMode: "full-access",
              resumeSessionId: "glm-v033-session",
              setup: glmSetup("bypass_permissions"),
              pickFrames: resetToDefault("glm-v033-session"),
              storedOptions: escalatingPicks,
            });
            assert.equal(resumed.providerInstanceId, "glm-acp");
            assert.equal(resumed.nativeThreadId, "glm-v033-session");
            assert.equal(resumed.maxConcurrentDelegatedSessions, 3);
            assert.isNotEmpty(resumed.spawnEnvironments);
            for (const spawned of resumed.spawnEnvironments) {
              assert.equal(spawned?.Z_AI_API_KEY, key);
            }
          }).pipe(Effect.provide(layerTest), Effect.scoped),
      );

      const modeNotification = (update: Record<string, unknown>): Frame => ({
        type: "emit_inbound",
        frame: {
          kind: "notification",
          method: "session/update",
          params: { sessionId: "agent-session", update },
        },
      });
      const promptFrames = (...updates: ReadonlyArray<Frame>): ReadonlyArray<Frame> => [
        outbound("session/prompt"),
        ...updates,
        answer("session/prompt", { stopReason: "end_turn" }),
      ];

      it.effect.each([
        {
          label: "current_mode_update",
          update: { sessionUpdate: "current_mode_update", currentModeId: "bypass_permissions" },
        },
        {
          label: "config_option_update",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: glmSetup("bypass_permissions").configOptions,
          },
        },
      ])("restores default before the next prompt after a live $label escalation", ({ update }) =>
        Effect.gen(function* () {
          const { configurations } = yield* openWithStoredPicks({
            commandPath: GLM_COMMAND,
            runtimeMode: "full-access",
            setup: glmSetup("default"),
            turnModels: ["default", "default"],
            pickFrames: [
              ...promptFrames(modeNotification(update)),
              ...resetToDefault("agent-session"),
              ...promptFrames(),
            ],
          });
          // GLM's permission modes never reach the published live configuration.
          for (const configuration of configurations) {
            assert.deepEqual(configuration?.configOptions ?? [], []);
          }
        }).pipe(Effect.provide(layerTest)),
      );

      const escalation = {
        config: modeNotification({
          sessionUpdate: "config_option_update",
          configOptions: glmSetup("bypass_permissions").configOptions,
        }),
        legacy: modeNotification({
          sessionUpdate: "current_mode_update",
          currentModeId: "bypass_permissions",
        }),
      };
      const resetWrite = {
        config: (during: ReadonlyArray<Frame>): ReadonlyArray<Frame> => [
          outbound("session/set_config_option", {
            sessionId: "agent-session",
            configId: "mode",
            value: "default",
          }),
          ...during,
          answer("session/set_config_option", {
            configOptions: glmSetup("default").configOptions,
          }),
        ],
        legacy: (during: ReadonlyArray<Frame>): ReadonlyArray<Frame> => [
          outbound("session/set_mode", { sessionId: "agent-session", modeId: "default" }),
          ...during,
          answer("session/set_mode", {}),
        ],
      };
      const setupFor = {
        config: glmSetup("accept_edits"),
        legacy: { modes: glmSetup("accept_edits").modes },
      };

      it.effect.each(["config", "legacy"] as const)(
        "resets again when a %s mode escalation arrives during the reset write",
        (shape) =>
          openWithStoredPicks({
            commandPath: GLM_COMMAND,
            runtimeMode: "full-access",
            setup: setupFor[shape],
            pickFrames: [...resetWrite[shape]([escalation[shape]]), ...resetWrite[shape]([])],
            storedOptions: escalatingPicks,
          }).pipe(Effect.provide(layerTest)),
      );

      it.effect.each(["config", "legacy"] as const)(
        "refuses to prompt when a %s escalation outlasts both reset writes",
        (shape) =>
          openWithStoredPicks({
            commandPath: GLM_COMMAND,
            runtimeMode: "full-access",
            setup: setupFor[shape],
            pickFrames: [
              ...resetWrite[shape]([escalation[shape]]),
              ...resetWrite[shape]([escalation[shape]]),
            ],
            storedOptions: escalatingPicks,
            failsConfiguration: true,
          }).pipe(Effect.provide(layerTest)),
      );

      // A legacy mode update during a mode-option write outranks the write's stale reply, so
      // the retry goes out instead of trusting the reply's `default`.
      it.effect.each([
        { label: "resets again", second: [], failsConfiguration: false },
        {
          label: "refuses to prompt after a second escalation",
          second: [escalation.legacy],
          failsConfiguration: true,
        },
      ])(
        "$label when a legacy mode update interrupts a config reset write",
        ({ second, failsConfiguration }) =>
          openWithStoredPicks({
            commandPath: GLM_COMMAND,
            runtimeMode: "full-access",
            setup: glmSetup("accept_edits"),
            pickFrames: [...resetWrite.config([escalation.legacy]), ...resetWrite.config(second)],
            storedOptions: escalatingPicks,
            failsConfiguration,
          }).pipe(Effect.provide(layerTest)),
      );

      it.effect("keeps a legacy reset confirmed through a model-only config update", () =>
        openWithStoredPicks({
          commandPath: GLM_COMMAND,
          runtimeMode: "full-access",
          setup: setupFor.legacy,
          pickFrames: resetWrite.legacy([
            modeNotification({
              sessionUpdate: "config_option_update",
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "glm-5",
                  options: [{ value: "glm-5", name: "GLM-5" }],
                },
              ],
            }),
          ]),
          storedOptions: escalatingPicks,
        }).pipe(Effect.provide(layerTest)),
      );

      it.effect("refuses to prompt when a mode update escalates during plan entry", () => {
        const withPlan = [...glmModes, "plan"];
        return openWithStoredPicks({
          commandPath: GLM_COMMAND,
          runtimeMode: "full-access",
          setup: {
            modes: {
              currentModeId: "default",
              availableModes: withPlan.map((id) => ({ id, name: id })),
            },
          },
          turnModels: ["default"],
          turnInteractionModes: ["plan"],
          pickFrames: [
            outbound("session/set_mode", { sessionId: "agent-session", modeId: "plan" }),
            escalation.legacy,
            answer("session/set_mode", {}),
          ],
          failsConfiguration: true,
        }).pipe(Effect.provide(layerTest));
      });

      it.effect("enters GLM's plan mode for a plan turn and restores default for build", () => {
        const withPlan = [...glmModes, "plan"];
        const planSetup = (mode: string) => ({
          configOptions: [
            {
              ...glmSetup(mode).configOptions[0],
              currentValue: mode,
              options: withPlan.map((value) => ({ value, name: value })),
            },
          ],
          modes: { currentModeId: mode, availableModes: withPlan.map((id) => ({ id, name: id })) },
        });
        return openWithStoredPicks({
          commandPath: GLM_COMMAND,
          runtimeMode: "full-access",
          setup: planSetup("default"),
          turnModels: ["default", "default", "default"],
          turnInteractionModes: ["plan", "default", "default"],
          pickFrames: [
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "mode",
              value: "plan",
            }),
            answer("session/set_config_option", { configOptions: planSetup("plan").configOptions }),
            ...promptFrames(),
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "mode",
              value: "default",
            }),
            answer("session/set_config_option", {
              configOptions: planSetup("default").configOptions,
            }),
            ...promptFrames(),
            ...promptFrames(),
          ],
        }).pipe(Effect.provide(layerTest));
      });

      it.effect("still applies a picked mode for an agent that is not GLM", () =>
        openWithStoredPicks({
          setup: glmSetup("default"),
          pickFrames: [
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "mode",
              value: "accept_edits",
            }),
            answer("session/set_config_option", {
              configOptions: glmSetup("accept_edits").configOptions,
            }),
          ],
          storedOptions: [{ id: "mode", value: "accept_edits" }],
        }).pipe(Effect.provide(layerTest)),
      );
    });

    const modelOption = (id: string, currentValue: string, grouped = false) => ({
      id,
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: grouped
        ? [{ group: "models", name: "Models", options: [{ value: "default", name: "Default" }] }]
        : [{ value: "auto", name: "Auto" }],
    });
    const configOptionUpdate = (configOptions: ReadonlyArray<unknown>): Frame => ({
      type: "emit_inbound",
      frame: {
        kind: "notification",
        method: "session/update",
        params: {
          sessionId: "agent-session",
          update: { sessionUpdate: "config_option_update", configOptions },
        },
      },
    });
    const prompt = (...updates: ReadonlyArray<Frame>): ReadonlyArray<Frame> => [
      outbound("session/prompt"),
      ...updates,
      answer("session/prompt", { stopReason: "end_turn" }),
    ];
    const setModel = (modelId: string): ReadonlyArray<Frame> => [
      outbound("session/set_model", { sessionId: "agent-session", modelId }),
      answer("session/set_model", {}),
    ];

    it.effect(
      "discovers session models and switches through live model configuration changes",
      () =>
        Effect.gen(function* () {
          const flatOption = (current: string) => modelOption("live-model", current);
          const groupedOption = (current: string) =>
            modelOption("replacement-model", current, true);
          const { configurations } = yield* openWithStoredPicks({
            setup: {
              models: {
                currentModelId: "glm-5",
                availableModels: ["glm-5", "auto", "default"].map((modelId) => ({
                  modelId,
                  name: modelId,
                })),
              },
            },
            customModels: ["custom-model"],
            storedModel: "default",
            turnModels: [
              "glm-5",
              "custom-model",
              "auto",
              "default",
              "glm-5",
              "custom-model",
              "auto",
              "custom-model",
              "default",
              "glm-5",
            ],
            pickFrames: [
              ...setModel("default"),
              ...setModel("glm-5"),
              ...prompt(),
              ...setModel("custom-model"),
              ...prompt(),
              ...setModel("auto"),
              ...prompt(),
              ...setModel("default"),
              ...prompt(),
              ...setModel("glm-5"),
              ...prompt(configOptionUpdate([flatOption("glm-5")])),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "live-model",
                value: "custom-model",
              }),
              answer("session/set_config_option", { configOptions: [flatOption("custom-model")] }),
              ...prompt(),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "live-model",
                value: "auto",
              }),
              answer("session/set_config_option", { configOptions: [flatOption("auto")] }),
              ...prompt(configOptionUpdate([groupedOption("auto")])),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "replacement-model",
                value: "custom-model",
              }),
              answer("session/set_config_option", {
                configOptions: [groupedOption("custom-model")],
              }),
              ...prompt(),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "replacement-model",
                value: "default",
              }),
              answer("session/set_config_option", { configOptions: [groupedOption("default")] }),
              ...prompt(configOptionUpdate([])),
              ...setModel("glm-5"),
              ...prompt(),
            ],
          });
          assert.deepEqual(
            configurations.map((configuration) => ({
              models: configuration?.models.map((model) => model.id),
              current: configuration?.currentModelId,
            })),
            [
              { models: ["glm-5", "auto", "default"], current: "default" },
              { models: [], current: "glm-5" },
              { models: [], current: null },
              { models: [], current: "auto" },
              { models: [], current: "default" },
              { models: ["auto"], current: null },
              { models: [], current: null },
              { models: ["default"], current: null },
              { models: [], current: null },
              { models: ["glm-5", "auto", "default"], current: "default" },
              { models: [], current: "glm-5" },
            ],
          );
        }).pipe(Effect.provide(layerTest)),
    );

    it.effect.each([
      "config",
      "legacy",
      "updated-config",
      "removed-config",
      "configuration-update",
      "unavailable-before-configuration",
    ] as const)(
      "rejects an unavailable explicit model in a %s catalog before inference",
      (catalog) => {
        const duringTurn = catalog === "updated-config" || catalog === "removed-config";
        const duringConfiguration = catalog === "configuration-update";
        const changesOptions =
          duringConfiguration || catalog === "unavailable-before-configuration";
        const model = duringTurn || duringConfiguration ? "glm-5" : "missing";
        const restrictedOption = {
          ...modelOption("model", "other"),
          options: [{ value: "other", name: "Other" }],
        };
        return openWithStoredPicks({
          setup: {
            ...(catalog === "legacy" || catalog === "removed-config"
              ? {
                  models: {
                    currentModelId: "other",
                    availableModels: [{ modelId: "other", name: "Other" }],
                  },
                }
              : {}),
            configOptions:
              catalog === "legacy"
                ? []
                : [
                    {
                      ...modelOption("model", "glm-5"),
                      options: [{ value: "glm-5", name: "GLM-5" }],
                    },
                    ...(changesOptions ? [permissionModeOption("ask")] : []),
                  ],
          },
          storedModel: model,
          ...(duringTurn ? { turnModels: [model, model] } : {}),
          ...(changesOptions ? { storedModePick: "auto" } : {}),
          rejectedModel: model,
          pickFrames: duringTurn
            ? prompt(configOptionUpdate(catalog === "removed-config" ? [] : [restrictedOption]))
            : duringConfiguration
              ? [
                  outbound("session/set_config_option", {
                    sessionId: "agent-session",
                    configId: "permission-mode",
                    value: "auto",
                  }),
                  answer("session/set_config_option", {
                    configOptions: [restrictedOption, permissionModeOption("auto")],
                  }),
                ]
              : [],
        }).pipe(Effect.provide(layerTest));
      },
    );

    // regression: #19519 models come from session model state, not a hardcoded list
    it.effect("keeps unadvertised default and auto selections agent-controlled", () =>
      Effect.gen(function* () {
        const { configurations } = yield* openWithStoredPicks({
          setup: {
            models: {
              currentModelId: "glm-5",
              availableModels: ["glm-5", "other"].map((modelId) => ({ modelId, name: modelId })),
            },
          },
          storedModel: "default",
          turnModels: ["auto", "default", "other", "default", "auto", "default", "auto"],
          pickFrames: [
            ...prompt(),
            ...prompt(),
            ...setModel("other"),
            ...prompt(
              configOptionUpdate([
                {
                  ...modelOption("live-model", "other"),
                  options: [{ value: "other", name: "Other" }],
                },
              ]),
            ),
            ...prompt(),
            ...prompt(),
            ...prompt(
              configOptionUpdate([
                {
                  ...modelOption("replacement-model", "other", true),
                  options: [
                    {
                      group: "models",
                      name: "Models",
                      options: [{ value: "other", name: "Other" }],
                    },
                  ],
                },
              ]),
            ),
            ...prompt(),
          ],
        });
        assert.deepEqual(
          configurations.map((configuration) => configuration?.currentModelId),
          ["glm-5", "glm-5", "glm-5", "other", "other", "other", "other", "other"],
        );
      }).pipe(Effect.provide(layerTest)),
    );

    it.effect(
      "fails configuration when an option write errors for a reason other than refusal",
      () => {
        const sessionModel = (currentValue: string) => ({
          ...modelOption("model", currentValue),
          options: ["default", "named"].map((value) => ({ value, name: value })),
        });
        const thinking = {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "low",
          options: ["low", "high"].map((value) => ({ value, name: value })),
        };
        return openWithStoredPicks({
          setup: { configOptions: [sessionModel("default")] },
          storedModel: "named",
          storedOptions: [
            { id: "thinking", value: "high" },
            { id: "unavailable", value: "x" },
          ],
          failsConfiguration: true,
          pickFrames: [
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "model",
              value: "named",
            }),
            answer("session/set_config_option", {
              configOptions: [sessionModel("named"), thinking],
            }),
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "thinking",
              value: "high",
            }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/set_config_option",
                error: { code: -32603, message: "Internal error" },
              },
            },
          ],
        }).pipe(Effect.provide(layerTest));
      },
    );

    const modelOptions = [
      { id: "fast", name: "Fast", category: "model", type: "boolean", currentValue: false },
      {
        id: " ",
        name: "Unnamed",
        category: "model",
        type: "select",
        currentValue: "unaddressable",
        options: [{ value: "unaddressable", name: "Unaddressable" }],
      },
      {
        id: "provider",
        name: "Provider",
        category: "model",
        type: "select",
        currentValue: "gateway",
        options: [
          {
            group: "hosted",
            name: "Hosted",
            options: [
              { value: "gateway", name: "Gateway" },
              { value: "codex", name: "Codex" },
            ],
          },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "later-model",
        options: [{ value: "later-model", name: "Later model" }],
      },
    ] as const;

    it.effect("opens a model from the catalog by writing the first usable model select", () =>
      Effect.gen(function* () {
        const setup = { sessionId: "agent-session", configOptions: modelOptions };
        const catalog = acpRegistryProbeResult(ProviderInstanceId.make("acp-registry-mode-pick"), {
          sessionId: setup.sessionId,
          initializeResult: { protocolVersion: 1 },
          sessionSetupResult: {
            ...setup,
            // The catalog uses the normalized groupId; ACP v1 sends group on the wire.
            configOptions: modelOptions.map((option) =>
              option.id === "provider"
                ? {
                    ...option,
                    options: [{ ...option.options[0], groupId: option.options[0].group }],
                  }
                : option,
            ),
          },
          modelConfigId: "provider",
        });
        assert.deepEqual(catalog.models, [
          { id: "gateway", name: "Gateway", description: null },
          { id: "codex", name: "Codex", description: null },
        ]);
        assert.equal(catalog.currentModelId, "gateway");
        const model = catalog.models[1]?.id;
        assert.isDefined(model);
        const opened = yield* openWithStoredPicks({
          setup,
          pickFrames: [
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "provider",
              value: "codex",
            }),
            answer("session/set_config_option", {
              configOptions: modelOptions.map((option) =>
                option.id === "provider" ? { ...option, currentValue: "codex" } : option,
              ),
            }),
          ],
          storedModel: model,
        });
        assert.equal(opened.configurations.at(-1)?.currentModelId, "codex");
      }).pipe(Effect.provide(layerTest)),
    );
  });

  it.effect("the agent process env names the thread it serves", () =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const endpoint = "http://127.0.0.1:43123/mcp";
      const instanceId = ProviderInstanceId.make("acp-registry-thread-env");
      const threadId = ThreadId.make("thread-acp-registry-thread-env");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-registry-thread-env"),
        threadId,
        providerSessionId: "mcp-session-acp-registry-thread-env",
        providerInstanceId: instanceId,
        endpoint,
        authorizationHeader: "Bearer thread-env-token",
        browserToolsAvailable: false,
      });
      // Several agents can run from one directory at once; the spawn env is how
      // a process the agent starts (an MCP server, a shell tool) finds its own
      // T3 thread, the same way Claude and Codex sessions do.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnEnvironments: Array<Record<string, unknown> | undefined> = [];
      const capturingSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (command._tag === "StandardCommand") spawnEnvironments.push(command.options.env);
        }).pipe(Effect.andThen(spawner.spawn(command))),
      );
      const withCapturedSpawns = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner),
        );
      const adapter = yield* withCapturedSpawns(
        makeAcpRegistryAdapterV2({
          selfInvocation,
          instanceId,
          settings: yield* decodeAcpRegistryAdapterSettings({
            source: "local",
            commandPath: "/opt/acp/bin/acp-agent",
          }),
          environment: {},
        }).pipe(
          Effect.provide(
            Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
              resolve: () =>
                Effect.succeed({
                  spawn: {
                    command: process.execPath,
                    args: [mockAgentPath],
                    env: toMockAgentEnv({ sessionLifecycle: true }),
                  },
                }),
            }),
          ),
        ),
      );
      yield* withCapturedSpawns(
        openAcpTestSession(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-registry-thread-env"),
        }),
      );
      const agentEnvironment = spawnEnvironments.find(
        (environment) => environment?.T3_ACP_SESSION_LIFECYCLE === "1",
      );
      assert.isDefined(agentEnvironment, "the agent itself must have been spawned");
      assert.equal(agentEnvironment?.HOBOTNICA_THREAD_ID, "thread-acp-registry-thread-env");
      assert.equal(agentEnvironment?.HOBOTNICA_ACP_MCP_ENDPOINT, endpoint);
      assert.equal(agentEnvironment?.HOBOTNICA_ACP_MCP_AUTHORIZATION, "Bearer thread-env-token");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caps GLM's concurrent delegated sessions at 3 unless configured", () =>
    Effect.gen(function* () {
      const adapterFor = (settings: Record<string, unknown>) =>
        Effect.gen(function* () {
          return yield* makeAcpRegistryAdapterV2({
            selfInvocation: yield* resolveSelfInvocation(),
            instanceId: ProviderInstanceId.make("acp-registry-concurrency"),
            settings: yield* decodeAcpRegistryAdapterSettings(settings),
            environment: {},
          }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
        });
      const glm = { source: "local", commandPath: "/opt/glm/bin/glm-acp-agent" };
      const other = { source: "registry", agentId: "devin" };
      assert.equal((yield* adapterFor(glm)).maxConcurrentDelegatedSessions, 3);
      assert.equal(
        (yield* adapterFor({ ...glm, maxConcurrentDelegatedSessions: 20 }))
          .maxConcurrentDelegatedSessions,
        20,
      );
      assert.isUndefined((yield* adapterFor(other)).maxConcurrentDelegatedSessions);
      assert.equal(
        (yield* adapterFor({ ...other, maxConcurrentDelegatedSessions: 7 }))
          .maxConcurrentDelegatedSessions,
        7,
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { httpMcpFails: false, transports: ["http"], shellFallback: false },
    { httpMcpFails: true, transports: ["http", "stdio"], shellFallback: true },
  ])(
    "gives GLM HTTP MCP and states the transport it ended up with (HTTP MCP fails: $httpMcpFails)",
    ({ httpMcpFails, transports, shellFallback }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockAgentPath = yield* bundledMockAgentPath;
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-http-mcp-" });
        const requestLog = path.join(logs, "requests.ndjson");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
        const instanceId = ProviderInstanceId.make("glm-http-mcp");
        const threadId = ThreadId.make("thread-glm-http-mcp");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-glm-http-mcp"),
          threadId,
          providerSessionId: "mcp-session-glm-http-mcp",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer glm-http-mcp",
          browserToolsAvailable: false,
        });
        const adapter = yield* makeAcpRegistryAdapterV2({
          selfInvocation: yield* resolveSelfInvocation(),
          instanceId,
          settings: yield* decodeAcpRegistryAdapterSettings({
            source: "local",
            commandPath: "/opt/glm/bin/glm",
          }),
          environment: {},
          makeRuntime: ({ processEnvironment, ...input }) =>
            AcpSessionRuntime.make({
              ...input,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                env: {
                  ...processEnvironment,
                  // This profile advertises a `default` mode, as glm-acp-agent does.
                  ...toMockAgentEnv({
                    antigravity: true,
                    mcpHttp: true,
                    requestLogPath: requestLog,
                    hangPromptForever: true,
                    ...(httpMcpFails
                      ? {
                          httpMcpNewSessionErrorData: {
                            details: "MCP hobotnica initialize failed: fetch failed",
                          },
                        }
                      : {}),
                  }),
                },
              },
            }).pipe(
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (request, options) =>
                  Deferred.succeed(promptReceived, request).pipe(
                    Effect.andThen(runtime.prompt(request, options)),
                  ),
              })),
            ),
        }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
        const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-glm-http-mcp"),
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
        const sent = JSON.stringify((yield* Deferred.await(promptReceived)).prompt);
        const sessionSetups = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { mcpServers?: ReadonlyArray<{ type?: string; name: string }> };
              },
          )
          .filter((request) => request.method === "session/new");
        assert.deepEqual(
          sessionSetups.map(({ params }) =>
            params?.mcpServers?.map((server) => server.type ?? "stdio"),
          ),
          transports.map((transport) => [transport]),
        );
        for (const { params } of sessionSetups) {
          assert.include(JSON.stringify(params?.mcpServers), '"value":"deferred-proxy"');
        }
        assert.include(sent, "`tool_call`");
        if (shellFallback) assert.include(sent, "acp-mcp-call");
        else assert.notInclude(sent, "acp-mcp-call");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  /** A GLM session on the mock agent whose HTTP MCP setups fail for `httpMcpErrorMethods`. */
  const openGlmHttpMcpFallbackSession = Effect.fnUntraced(function* (input: {
    readonly httpMcpErrorMethods: NonNullable<AcpMockAgentOptions["httpMcpErrorMethods"]>;
    /** Extra agent environment for the n-th spawned agent process, counting from 1. */
    readonly agentEnvironment?: (ordinal: number) => Record<string, string>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* bundledMockAgentPath;
    const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-mcp-fallback-" });
    const requestLog = path.join(logs, "requests.ndjson");
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    const natives: Array<RuntimeService> = [];
    const prompts = yield* Queue.unbounded<string>();
    const instanceId = ProviderInstanceId.make("glm-http-mcp-fallback");
    const threadId = ThreadId.make("thread-glm-http-mcp-fallback");
    const forkThreadId = ThreadId.make("thread-glm-http-mcp-fallback-fork");
    for (const id of [threadId, forkThreadId]) {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make(`environment-${id}`),
        threadId: id,
        providerSessionId: `mcp-session-${id}`,
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: `Bearer ${id}`,
        browserToolsAvailable: false,
      });
    }
    const adapter = yield* makeAcpRegistryAdapterV2({
      selfInvocation: yield* resolveSelfInvocation(),
      instanceId,
      settings: yield* decodeAcpRegistryAdapterSettings({
        source: "local",
        commandPath: "/opt/glm/bin/glm",
      }),
      environment: {},
      makeRuntime: ({ processEnvironment, ...runtimeInput }) =>
        AcpSessionRuntime.make({
          ...runtimeInput,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            env: {
              ...processEnvironment,
              ...toMockAgentEnv({
                antigravity: true,
                mcpHttp: true,
                sessionLifecycle: true,
                requestLogPath: requestLog,
                httpMcpNewSessionErrorData: {
                  details: "MCP hobotnica initialize failed: fetch failed",
                },
                httpMcpErrorMethods: input.httpMcpErrorMethods,
              }),
              ...input.agentEnvironment?.(natives.length + 1),
            },
          },
        }).pipe(
          Effect.map((runtime): RuntimeService => {
            natives.push(runtime);
            return {
              ...runtime,
              prompt: (request, options) =>
                Queue.offer(prompts, JSON.stringify(request.prompt)).pipe(
                  Effect.andThen(runtime.prompt(request, options)),
                ),
            };
          }),
        ),
    }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const session = yield* openAcpTestSession(adapter, {
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-glm-http-mcp-fallback"),
      events,
    });
    let ordinal = 0;
    return {
      ...session,
      threadId,
      forkThreadId,
      natives,
      prompts,
      /** Starts the next turn and waits for its terminal. */
      runTurn: Effect.gen(function* () {
        ordinal += 1;
        yield* session.runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread: session.providerThread,
            instanceId,
            runtimePolicy: session.runtimePolicy,
            now: yield* DateTime.now,
            ordinal,
          }),
        );
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal") return event;
        }
      }),
      /** Each session setup the agent received, with the MCP transports it carried. */
      sessionSetups: fileSystem.readFileString(requestLog).pipe(
        Effect.map((log) =>
          log
            .trim()
            .split("\n")
            .map(
              (line) =>
                JSON.parse(line) as {
                  method?: string;
                  params?: { mcpServers?: ReadonlyArray<{ type?: string }> };
                },
            )
            .filter(({ method }) => method?.startsWith("session/") === true)
            .flatMap(({ method, params }) =>
              params?.mcpServers === undefined
                ? []
                : [`${method}:${params.mcpServers.map((server) => server.type ?? "stdio")}`],
            ),
        ),
      ),
    };
  });

  const ALL_SESSION_SETUPS = [
    "session/new",
    "session/load",
    "session/resume",
    "session/fork",
  ] as const;

  it.effect("keeps a stdio-fallback GLM session on stdio when a fork fails", () =>
    Effect.gen(function* () {
      const session = yield* openGlmHttpMcpFallbackSession({
        httpMcpErrorMethods: ALL_SESSION_SETUPS,
        agentEnvironment: () => toMockAgentEnv({ failForkSession: true }),
      });
      yield* session.runtime
        .forkThread({
          sourceProviderThread: session.providerThread,
          targetThreadId: session.forkThreadId,
        })
        .pipe(Effect.flip);
      // A fork that fails while attaching HTTP MCP leaves the active session's transport alone.
      const native = session.natives[1]!;
      yield* native
        .forkSession("mock-session-1", {
          mcpServers: [],
          acpMcpServers: [],
          httpMcpServers: [
            { type: "http", name: "hobotnica", url: "http://127.0.0.1:43123/mcp", headers: [] },
          ],
        })
        .pipe(Effect.flip);
      assert.equal(yield* native.mcpTransport!, "stdio");
      assert.equal((yield* session.runTurn).status, "completed");
      assert.include(yield* Queue.take(session.prompts), "acp-mcp-call");
      assert.deepEqual(yield* session.sessionSetups, [
        "session/new:http",
        "session/new:stdio",
        "session/fork:stdio",
        "session/fork:http",
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps a stdio-fallback GLM session on stdio across a runtime restart", () =>
    Effect.gen(function* () {
      const session = yield* openGlmHttpMcpFallbackSession({
        httpMcpErrorMethods: ALL_SESSION_SETUPS,
        // The first agent refuses HTTP MCP; the second hosts a prompt that never ends.
        agentEnvironment: (ordinal) =>
          ordinal === 2 ? toMockAgentEnv({ hangPromptForever: true }) : {},
      });
      const hung = yield* session.runTurn.pipe(Effect.forkScoped);
      yield* Queue.take(session.prompts);
      yield* session.natives[1]!.notify("_test/exit", {});
      assert.equal((yield* Fiber.join(hung)).status, "failed");

      assert.equal((yield* session.runTurn).status, "completed");
      assert.include(yield* Queue.take(session.prompts), "acp-mcp-call");
      assert.lengthOf(session.natives, 3);
      assert.deepEqual(yield* session.sessionSetups, [
        "session/new:http",
        "session/new:stdio",
        "session/new:stdio",
        "session/resume:stdio",
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("falls back to stdio MCP when a GLM session resume refuses HTTP MCP", () =>
    Effect.gen(function* () {
      const session = yield* openGlmHttpMcpFallbackSession({
        // ACP v2 resumes through `session/resume`, which the mock serves as a load.
        httpMcpErrorMethods: ["session/load", "session/resume"],
        agentEnvironment: (ordinal) =>
          ordinal === 1 ? toMockAgentEnv({ hangPromptForever: true }) : {},
      });
      const hung = yield* session.runTurn.pipe(Effect.forkScoped);
      assert.notInclude(yield* Queue.take(session.prompts), "acp-mcp-call");
      yield* session.natives[0]!.notify("_test/exit", {});
      assert.equal((yield* Fiber.join(hung)).status, "failed");

      assert.equal((yield* session.runTurn).status, "completed");
      assert.include(yield* Queue.take(session.prompts), "acp-mcp-call");
      assert.deepEqual(yield* session.sessionSetups, [
        "session/new:http",
        "session/new:http",
        "session/resume:http",
        "session/new:stdio",
        "session/resume:stdio",
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("falls back to stdio MCP when a GLM fork refuses HTTP MCP", () =>
    Effect.gen(function* () {
      const session = yield* openGlmHttpMcpFallbackSession({
        httpMcpErrorMethods: ["session/fork"],
      });
      const forked = yield* session.runtime.forkThread({
        sourceProviderThread: session.providerThread,
        targetThreadId: session.forkThreadId,
      });
      assert.equal(forked.nativeThreadRef?.nativeId, "mock-session-1-fork");
      assert.lengthOf(session.natives, 1);
      assert.deepEqual(yield* session.sessionSetups, [
        "session/new:http",
        "session/fork:http",
        "session/fork:stdio",
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("counts per-turn usage for a local glm command", () =>
    Effect.gen(function* () {
      const session = yield* openLocalReplaySession(
        [
          // GLM reports per-turn usage on the v1 prompt response.
          ...localFrames.open,
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              result: {
                stopReason: "end_turn",
                usage: { totalTokens: 3_000, inputTokens: 2_500, outputTokens: 500 },
              },
            },
          },
          localFrames.closeRequest,
          localFrames.closed,
        ],
        { source: "local", commandPath: "/opt/glm/bin/glm" },
      );
      yield* session.runtime.startTurn(session.turnInput(1)).pipe(Effect.forkScoped);
      const events = yield* session.until((event) => event.type === "turn.terminal");
      const completed = events.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepEqual(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.turnTokenUsage : null,
        {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 2_500,
          outputTokens: 500,
        },
      );
      const terminal = events.at(-1)!;
      if (terminal.type !== "turn.terminal") throw new Error("Missing terminal");
      assert.equal(terminal.status, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("warns when a local ACP executable name does not match GLM detection", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const captureWarnings = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
          }
        }),
      ]);
      const promptFrames = [
        ...localFrames.open,
        {
          type: "expect_outbound",
          frame: { kind: "request", method: "session/prompt", params: "<any>" },
        },
        {
          type: "emit_inbound",
          frame: {
            kind: "response",
            method: "session/prompt",
            result: {
              stopReason: "end_turn",
              usage: { totalTokens: 3_000, inputTokens: 2_500, outputTokens: 500 },
            },
          },
        },
        localFrames.closeRequest,
        localFrames.closed,
      ];

      const wrapperSession = yield* openLocalReplaySession(promptFrames, {
        source: "local",
        commandPath: "/opt/bin/my-wrapper",
      }).pipe(Effect.provide(captureWarnings));
      assert.equal(warnings.length, 1);
      assert.include(warnings[0], "does not match GLM detection");
      yield* wrapperSession.runtime.startTurn(wrapperSession.turnInput(1)).pipe(Effect.forkScoped);
      const wrapperEvents = yield* wrapperSession.until((event) => event.type === "turn.terminal");
      const wrapperCompleted = wrapperEvents.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepEqual(
        wrapperCompleted?.type === "provider_turn.updated"
          ? wrapperCompleted.providerTurn.turnTokenUsage
          : null,
        {
          usageScope: "main_agent",
          usageStatus: "unavailable",
          hasSubagents: false,
        },
      );

      warnings.length = 0;
      yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId: ProviderInstanceId.make("glm-matching-name"),
        settings: yield* decodeAcpRegistryAdapterSettings({
          source: "local",
          commandPath: "/opt/bin/glm-acp-agent",
        }),
        environment: {},
      }).pipe(Effect.provide(Layer.mergeAll(layerInjectedRuntimeCatalog, captureWarnings)));
      assert.deepEqual(warnings, []);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  describe("GLM failures, pacing and watchdog", () => {
    const GLM_SESSION = "glm-native";
    const GLM_SETTINGS = { source: "local", commandPath: "/opt/glm/bin/glm" };
    const OTHER_SETTINGS = { source: "local", commandPath: "/opt/bin/other-agent" };
    const RATE_LIMITED = {
      code: -32603,
      message: "Internal error",
      data: { details: "429 Rate limit reached for requests" },
    };
    const layerGlmTest = Layer.mergeAll(layerTest, AcpRegistryRuntimeCoordinator.layer);

    interface AgentFrame {
      readonly method?: string;
      readonly id?: number;
    }

    interface GlmAgent {
      readonly outgoing: Queue.Queue<AgentFrame>;
      readonly send: (frame: object) => Effect.Effect<boolean>;
      /** Every frame the client wrote, by method. */
      readonly frames: Array<string>;
      /** Ends the agent process with exit code 1. */
      readonly exit: Effect.Effect<void>;
    }

    /** One in-memory agent process per runtime, so a test answers every prompt itself. */
    const makeAgents = () => {
      const agents: Array<GlmAgent> = [];
      const makeRuntime = (input: AcpAdapterV2RuntimeInput) =>
        Effect.gen(function* () {
          const outgoing = yield* Queue.unbounded<AgentFrame>();
          const incoming = yield* Queue.unbounded<Uint8Array>();
          const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          const frames: Array<string> = [];
          const encoder = new TextEncoder();
          const decoder = new TextDecoder();
          const send = (frame: object) =>
            Queue.offer(
              incoming,
              encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`),
            );
          agents.push({
            outgoing,
            send,
            frames,
            exit: Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(Effect.asVoid),
          });
          const spawner = ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(4_200 + agents.length),
                exitCode: Deferred.await(exited),
                exitStatus: Effect.map(Deferred.await(exited), (code) => ({
                  _tag: "Exited" as const,
                  code,
                })),
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.forEach((bytes: Uint8Array) => {
                  const frame = JSON.parse(decoder.decode(bytes)) as AgentFrame;
                  frames.push(frame.method ?? "response");
                  if (frame.id !== undefined && frame.method === "initialize") {
                    return send({
                      id: frame.id,
                      result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
                    });
                  }
                  if (frame.id !== undefined && frame.method === "session/new") {
                    // glm-acp-agent starts every session in its `default` mode.
                    return send({
                      id: frame.id,
                      result: {
                        sessionId: GLM_SESSION,
                        modes: {
                          currentModeId: "default",
                          availableModes: [{ id: "default", name: "default" }],
                        },
                      },
                    });
                  }
                  return Queue.offer(outgoing, frame);
                }),
                // The pipe closes with the process.
                stdout: Stream.fromQueue(incoming).pipe(
                  Stream.interruptWhen(Deferred.await(exited)),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          );
          return yield* AcpSessionRuntime.make({
            ...input,
            spawn: { command: "glm", args: [] },
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        });
      return { agents, makeRuntime };
    };

    const openGlmSession = Effect.fnUntraced(function* (input: {
      readonly adapter: Effect.Success<ReturnType<typeof makeAcpRegistryAdapterV2>>;
      readonly agent: () => GlmAgent;
      readonly seat: string;
      readonly sessionScope?: Scope.Scope;
    }) {
      const threadId = ThreadId.make(`thread-glm-${input.seat}`);
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(input.adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make(`session-glm-${input.seat}`),
        events,
        ...(input.sessionScope === undefined ? {} : { sessionScope: input.sessionScope }),
      });
      const agent = input.agent();
      let ordinal = 0;
      const nextEvent = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(events);
            if (predicate(event)) return event;
          }
        });
      return {
        agent,
        runtime,
        providerThread,
        /** Starts a turn and returns its provider turn id once it is running. */
        startTurn: Effect.gen(function* () {
          ordinal += 1;
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId: input.adapter.instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          const running = yield* nextEvent(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "running",
          );
          if (running.type !== "provider_turn.updated") throw new Error("Expected a turn");
          return running.providerTurn.id;
        }),
        nextEvent,
        /** Takes outgoing frames up to the next one for `method`. */
        takeOutgoing: (method: string) =>
          Effect.gen(function* () {
            while (true) {
              const frame = yield* Queue.take(agent.outgoing);
              if (frame.method === method) return frame;
            }
          }),
        takePromptId: Effect.gen(function* () {
          while (true) {
            const frame = yield* Queue.take(agent.outgoing);
            if (frame.method === "session/prompt" && frame.id !== undefined) return frame.id;
          }
        }),
        hasNoOutgoingPrompt: Queue.clear(agent.outgoing).pipe(
          Effect.map((frames) => !frames.some((frame) => frame.method === "session/prompt")),
        ),
        terminal: nextEvent((event) => event.type === "turn.terminal").pipe(
          Effect.map((event) => {
            if (event.type !== "turn.terminal") throw new Error("Expected a turn terminal");
            return event;
          }),
        ),
        pendingTerminal: Queue.clear(events).pipe(
          Effect.map((pending) => pending.some((event) => event.type === "turn.terminal")),
        ),
        reply: (id: number, result: unknown) => agent.send({ id, result }),
        fail: (id: number, error: unknown) => agent.send({ id, error }),
        say: (text: string) =>
          agent.send({
            method: "session/update",
            params: {
              sessionId: GLM_SESSION,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
            },
          }),
      };
    });

    // The fake agent speaks ACP v1, so a v2 idle `error` stop arrives as `_meta.v2Error`.
    const V2_ERROR_META = "v2Error";
    const withV2ErrorStops = (
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    ): AcpSessionRuntime.AcpSessionRuntime["Service"] => ({
      ...runtime,
      prompt: (payload, options) =>
        runtime.prompt(payload, options).pipe(
          Effect.map((result) => {
            const error = (result._meta as Record<string, unknown> | null | undefined)?.[
              V2_ERROR_META
            ];
            return error === undefined
              ? result
              : { stopReason: "error" as const, error: error as NonNullable<typeof result.error> };
          }),
        ),
    });

    const makeGlmAdapter = Effect.fnUntraced(function* (
      instance: string,
      settings: Record<string, unknown> = GLM_SETTINGS,
    ) {
      const { agents, makeRuntime } = makeAgents();
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId: ProviderInstanceId.make(instance),
        settings: yield* decodeAcpRegistryAdapterSettings(settings),
        environment: {},
        makeRuntime: (input) => makeRuntime(input).pipe(Effect.map(withV2ErrorStops)),
        // A cancel nobody asked for waits out a grace for the agent's exit.
        testHooks: {
          onDeferredFinalizeScheduled: (delay) =>
            TestClock.adjust(delay).pipe(Effect.forkDetach, Effect.asVoid),
        },
      }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
      let opened = 0;
      const open = (seat: string, sessionScope?: Scope.Scope) => {
        const index = opened++;
        return openGlmSession({
          adapter,
          agent: () => agents[index]!,
          seat,
          ...(sessionScope === undefined ? {} : { sessionScope }),
        });
      };
      return { adapter, open, agents };
    });

    it.effect("shows GLM's 429 and holds the instance's next prompts through the backoff", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const seatB = yield* glm.open("b");

        yield* seatA.startTurn;
        yield* seatA.fail(yield* seatA.takePromptId, RATE_LIMITED);
        const limited = yield* seatA.terminal;
        assert.equal(limited.status, "failed");
        assert.deepEqual(limited.failure, {
          class: "provider_error",
          message: "429 Rate limit reached for requests",
          code: "429",
          retryable: true,
        });

        yield* seatB.startTurn;
        yield* TestClock.adjust("2999 millis");
        assert.isTrue(yield* seatB.hasNoOutgoingPrompt);
        yield* TestClock.adjust("1 millis");
        yield* seatB.fail(yield* seatB.takePromptId, RATE_LIMITED);
        assert.equal((yield* seatB.terminal).failure?.code, "429");

        // A second consecutive 429 doubles down to the next backoff step.
        yield* seatA.startTurn;
        yield* TestClock.adjust("7999 millis");
        assert.isTrue(yield* seatA.hasNoOutgoingPrompt);
        yield* TestClock.adjust("1 millis");
        yield* seatA.reply(yield* seatA.takePromptId, { stopReason: "end_turn" });
        assert.equal((yield* seatA.terminal).status, "completed");

        // The clean prompt cleared the cooldown, so the next one goes straight out.
        yield* seatB.startTurn;
        yield* seatB.reply(yield* seatB.takePromptId, { stopReason: "end_turn" });
        assert.equal((yield* seatB.terminal).status, "completed");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("keeps each GLM instance's cooldown to itself", () =>
      Effect.gen(function* () {
        const first = yield* (yield* makeGlmAdapter("glm-a")).open("a");
        const second = yield* (yield* makeGlmAdapter("glm-b")).open("b");
        yield* first.startTurn;
        yield* first.fail(yield* first.takePromptId, RATE_LIMITED);
        assert.equal((yield* first.terminal).status, "failed");

        yield* second.startTurn;
        yield* second.reply(yield* second.takePromptId, { stopReason: "end_turn" });
        assert.equal((yield* second.terminal).status, "completed");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("stops a turn waiting out a cooldown without sending its prompt", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const seatB = yield* glm.open("b");
        yield* seatA.startTurn;
        yield* seatA.fail(yield* seatA.takePromptId, RATE_LIMITED);
        yield* seatA.terminal;

        const providerTurnId = yield* seatB.startTurn;
        yield* seatB.runtime.interruptTurn({
          providerThread: seatB.providerThread,
          providerTurnId,
        });
        assert.equal((yield* seatB.terminal).status, "interrupted");
        yield* TestClock.adjust("1 minute");
        assert.isTrue(yield* seatB.hasNoOutgoingPrompt);
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("pauses the instance after an ACP v2 error stop that reports a 429", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const seatB = yield* glm.open("b");
        yield* seatA.startTurn;
        yield* seatA.reply(yield* seatA.takePromptId, {
          stopReason: "end_turn",
          _meta: {
            [V2_ERROR_META]: {
              code: -32603,
              message: "Internal error",
              data: { details: "429 Too Many Requests" },
            },
          },
        });
        const limited = yield* seatA.terminal;
        assert.equal(limited.status, "failed");
        assert.equal(limited.failure?.code, "429");

        yield* seatB.startTurn;
        yield* TestClock.adjust("2999 millis");
        assert.isTrue(yield* seatB.hasNoOutgoingPrompt);
        yield* TestClock.adjust("1 millis");
        yield* seatB.reply(yield* seatB.takePromptId, { stopReason: "end_turn" });
        assert.equal((yield* seatB.terminal).status, "completed");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("keeps the backoff through cancelled and refused prompts", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const seatB = yield* glm.open("b");
        const steps: ReadonlyArray<readonly [string, number]> = [
          ["cancelled", 3_000],
          ["refusal", 8_000],
        ];
        // Each 429 after a stop that neither cleared nor reset the backoff climbs one step.
        for (const [stopReason, wait] of steps) {
          yield* seatA.startTurn;
          yield* seatA.fail(yield* seatA.takePromptId, RATE_LIMITED);
          assert.equal((yield* seatA.terminal).failure?.code, "429");
          yield* seatB.startTurn;
          yield* TestClock.adjust(`${wait - 1} millis`);
          assert.isTrue(yield* seatB.hasNoOutgoingPrompt);
          yield* TestClock.adjust("1 millis");
          yield* seatB.reply(yield* seatB.takePromptId, { stopReason });
          yield* seatB.terminal;
        }
        yield* seatA.startTurn;
        yield* seatA.fail(yield* seatA.takePromptId, RATE_LIMITED);
        yield* seatA.terminal;
        yield* seatB.startTurn;
        yield* TestClock.adjust("17999 millis");
        assert.isTrue(yield* seatB.hasNoOutgoingPrompt);
        yield* TestClock.adjust("1 millis");
        yield* seatB.reply(yield* seatB.takePromptId, { stopReason: "end_turn" });
        assert.equal((yield* seatB.terminal).status, "completed");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("keeps a newer cooldown when a prompt sent before its 429 finishes cleanly", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const seatB = yield* glm.open("b");
        yield* seatA.startTurn;
        const earlier = yield* seatA.takePromptId;
        yield* seatB.startTurn;
        yield* seatB.fail(yield* seatB.takePromptId, RATE_LIMITED);
        yield* seatB.terminal;
        yield* seatA.reply(earlier, { stopReason: "end_turn" });
        assert.equal((yield* seatA.terminal).status, "completed");

        yield* seatB.startTurn;
        yield* TestClock.adjust("2999 millis");
        assert.isTrue(yield* seatB.hasNoOutgoingPrompt);
        yield* TestClock.adjust("1 millis");
        yield* seatB.reply(yield* seatB.takePromptId, { stopReason: "end_turn" });
        assert.equal((yield* seatB.terminal).status, "completed");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("stops a turn waiting out a cooldown without any prompt or cancel frame", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const seatB = yield* glm.open("b");
        yield* seatA.startTurn;
        yield* seatA.fail(yield* seatA.takePromptId, RATE_LIMITED);
        yield* seatA.terminal;

        const providerTurnId = yield* seatB.startTurn;
        const agentB = glm.agents[1]!;
        const framesBeforeStop = agentB.frames.length;
        // Production's Stop always asks for a runtime restart.
        yield* seatB.runtime.interruptTurn({
          providerThread: seatB.providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        });
        assert.equal((yield* seatB.terminal).status, "interrupted");
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(agentB.frames.slice(framesBeforeStop), []);
        assert.notInclude(agentB.frames, "session/prompt");

        // The next turn reuses the same agent process.
        yield* seatB.startTurn;
        yield* seatB.reply(yield* seatB.takePromptId, { stopReason: "end_turn" });
        assert.equal((yield* seatB.terminal).status, "completed");
        assert.equal(glm.agents.length, 2);
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("closes a session whose turn waits out a cooldown", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const sessionScope = yield* Scope.make();
        const seatB = yield* glm.open("b", sessionScope);
        yield* seatA.startTurn;
        yield* seatA.fail(yield* seatA.takePromptId, RATE_LIMITED);
        yield* seatA.terminal;

        yield* seatB.startTurn;
        yield* Scope.close(sessionScope, Exit.void);
        assert.equal((yield* seatB.terminal).status, "interrupted");
        yield* TestClock.adjust("1 minute");
        assert.notInclude(glm.agents[1]!.frames, "session/prompt");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("fails a turn waiting out a cooldown as soon as the agent process exits", () =>
      Effect.gen(function* () {
        const glm = yield* makeGlmAdapter("glm-a");
        const seatA = yield* glm.open("a");
        const seatB = yield* glm.open("b");
        yield* seatA.startTurn;
        yield* seatA.fail(yield* seatA.takePromptId, RATE_LIMITED);
        yield* seatA.terminal;

        yield* seatB.startTurn;
        // No clock advance: the 3 second cooldown never runs out.
        yield* glm.agents[1]!.exit;
        const terminal = yield* seatB.terminal;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.class, "transport_error");
        assert.isTrue(terminal.failure?.retryable);
        assert.notInclude(glm.agents[1]!.frames, "session/prompt");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("reads a connection-lost notice after its reply segment closed", () =>
      Effect.gen(function* () {
        const session = yield* (yield* makeGlmAdapter("glm-a")).open("a");
        yield* session.startTurn;
        const promptId = yield* session.takePromptId;
        const update = (update: object) =>
          session.agent.send({
            method: "session/update",
            params: { sessionId: GLM_SESSION, update },
          });
        yield* session.say("Working on it.");
        yield* update({
          sessionUpdate: "tool_call",
          toolCallId: "read",
          title: "Read",
          status: "in_progress",
        });
        yield* session.say("\n\nConnection lost. Send a message to continue.\n");
        yield* update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "failed" });
        yield* update({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "late thought" },
        });
        yield* session.reply(promptId, { stopReason: "cancelled" });
        const terminal = yield* session.terminal;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.class, "transport_error");
        assert.equal(terminal.failure?.code, "connection_lost");
        assert.isTrue(terminal.failure?.retryable);
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("reads a connection-lost notice split across reply chunks", () =>
      Effect.gen(function* () {
        const session = yield* (yield* makeGlmAdapter("glm-a")).open("a");
        yield* session.startTurn;
        const promptId = yield* session.takePromptId;
        yield* session.say("Partial reply.\n\nConnection lost. Send a ");
        yield* session.say("message to continue.\n");
        yield* session.reply(promptId, { stopReason: "cancelled" });
        const terminal = yield* session.terminal;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.code, "connection_lost");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect.each([
      "Connection lost. Send a message to continue.",
      "Connection lost before a reply was saved. Your message is still in the session. Send another message to continue.",
    ])("fails a GLM turn cancelled by a lost connection: %s", (notice) =>
      Effect.gen(function* () {
        const session = yield* (yield* makeGlmAdapter("glm-a")).open("a");
        yield* session.startTurn;
        const promptId = yield* session.takePromptId;
        yield* session.say(`Partial reply.\n\n${notice}\n`);
        yield* session.reply(promptId, { stopReason: "cancelled" });
        const terminal = yield* session.terminal;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.threadDisposition, "reusable");
        assert.deepEqual(terminal.failure, {
          class: "transport_error",
          message: notice,
          code: "connection_lost",
          retryable: true,
        });
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("keeps other cancelled stops as before", () =>
      Effect.gen(function* () {
        const notice = "\n\nConnection lost. Send a message to continue.\n";
        const plain = yield* (yield* makeGlmAdapter("glm-a")).open("a");
        yield* plain.startTurn;
        const plainPrompt = yield* plain.takePromptId;
        yield* plain.say("Still working");
        yield* plain.reply(plainPrompt, { stopReason: "cancelled" });
        const plainTerminal = yield* plain.terminal;
        assert.equal(plainTerminal.status, "cancelled");
        assert.isNull(plainTerminal.failure);

        const other = yield* (yield* makeGlmAdapter("other", OTHER_SETTINGS)).open("other");
        yield* other.startTurn;
        const otherPrompt = yield* other.takePromptId;
        yield* other.say(notice);
        yield* other.reply(otherPrompt, { stopReason: "cancelled" });
        assert.equal((yield* other.terminal).status, "cancelled");

        const stopped = yield* (yield* makeGlmAdapter("glm-b")).open("b");
        const providerTurnId = yield* stopped.startTurn;
        const stoppedPrompt = yield* stopped.takePromptId;
        const stop = yield* stopped.runtime
          .interruptTurn({ providerThread: stopped.providerThread, providerTurnId })
          .pipe(Effect.forkScoped);
        yield* stopped.takeOutgoing("session/cancel");
        yield* stopped.say(notice);
        yield* stopped.reply(stoppedPrompt, { stopReason: "cancelled" });
        yield* Fiber.join(stop);
        assert.equal((yield* stopped.terminal).status, "interrupted");
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("reports GLM's four production failures as the wave fixtures replay them", () =>
      Effect.gen(function* () {
        // One instance each, so the 429 cooldown never holds another case's prompt.
        const rateLimited = yield* (yield* makeGlmAdapter("glm-429")).open("rate-limited");
        yield* rateLimited.startTurn;
        yield* rateLimited.fail(yield* rateLimited.takePromptId, RATE_LIMITED);

        const maxTokens = yield* (yield* makeGlmAdapter("glm-tokens")).open("max-tokens");
        yield* maxTokens.startTurn;
        yield* maxTokens.reply(yield* maxTokens.takePromptId, { stopReason: "max_tokens" });

        const turnLimit = yield* (yield* makeGlmAdapter("glm-turns")).open("turn-limit");
        yield* turnLimit.startTurn;
        yield* turnLimit.reply(yield* turnLimit.takePromptId, { stopReason: "max_turn_requests" });

        const connectionLost = yield* (yield* makeGlmAdapter("glm-connection")).open("lost");
        yield* connectionLost.startTurn;
        const lostPrompt = yield* connectionLost.takePromptId;
        yield* connectionLost.say(
          `Partial reply.\n\n${GLM_PRODUCTION_FAILURES.connectionLost.message}\n`,
        );
        yield* connectionLost.reply(lostPrompt, { stopReason: "cancelled" });

        const failures = {
          rateLimited: (yield* rateLimited.terminal).failure,
          maxTokens: (yield* maxTokens.terminal).failure,
          turnLimit: (yield* turnLimit.terminal).failure,
          connectionLost: (yield* connectionLost.terminal).failure,
        };
        assert.deepEqual(failures, GLM_PRODUCTION_FAILURES);
        for (const failure of Object.values(failures)) {
          assert.notEqual(failure?.message, "Internal error");
        }
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("names GLM's token setting when a reply hits max_tokens", () =>
      Effect.gen(function* () {
        const glm = yield* (yield* makeGlmAdapter("glm-a")).open("a");
        yield* glm.startTurn;
        yield* glm.reply(yield* glm.takePromptId, { stopReason: "max_tokens" });
        const glmFailure = (yield* glm.terminal).failure;
        assert.equal(glmFailure?.class, "provider_error");
        assert.equal(glmFailure?.code, "max_tokens");
        assert.include(glmFailure?.message ?? "", "ACP_GLM_MAX_TOKENS");
        assert.include(glmFailure?.message ?? "", "thought_level");

        const other = yield* (yield* makeGlmAdapter("other", OTHER_SETTINGS)).open("other");
        yield* other.startTurn;
        yield* other.reply(yield* other.takePromptId, { stopReason: "max_tokens" });
        assert.equal(
          (yield* other.terminal).failure?.message,
          "The agent stopped because its reply reached the output token limit.",
        );
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );

    it.effect("retires any agent's silent prompt after 15 minutes, paused while a tool runs", () =>
      Effect.gen(function* () {
        const glm = yield* (yield* makeGlmAdapter("glm-a")).open("a");
        yield* glm.startTurn;
        yield* glm.takePromptId;
        const buildTool = (status: string) =>
          glm.nextEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              (event.turnItem.nativeItemRef?.nativeId?.endsWith("build") ?? false) &&
              event.turnItem.status === status,
          );
        yield* glm.agent.send({
          method: "session/update",
          params: {
            sessionId: GLM_SESSION,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "build",
              title: "Build",
              status: "in_progress",
            },
          },
        });
        yield* buildTool("running");
        yield* TestClock.adjust("20 minutes");
        assert.isFalse(yield* glm.pendingTerminal);
        yield* glm.agent.send({
          method: "session/update",
          params: {
            sessionId: GLM_SESSION,
            update: { sessionUpdate: "tool_call_update", toolCallId: "build", status: "completed" },
          },
        });
        yield* buildTool("completed");
        yield* TestClock.adjust("14 minutes");
        assert.isFalse(yield* glm.pendingTerminal);
        yield* TestClock.adjust("1 minute");
        const terminal = yield* glm.terminal;
        assert.equal(terminal.status, "failed");
        assert.include(terminal.failure?.message ?? "", "GLM sent nothing for 15 minutes");

        const other = yield* (yield* makeGlmAdapter("other", OTHER_SETTINGS)).open("other");
        yield* other.startTurn;
        yield* other.takePromptId;
        yield* TestClock.adjust("14 minutes");
        assert.isFalse(yield* other.pendingTerminal);
        yield* TestClock.adjust("1 minute");
        assert.include(
          (yield* other.terminal).failure?.message ?? "",
          "The agent sent nothing for 15 minutes",
        );
      }).pipe(Effect.provide(layerGlmTest), Effect.scoped),
    );
  });
});
