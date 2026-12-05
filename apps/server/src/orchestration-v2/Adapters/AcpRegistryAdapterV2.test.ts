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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import * as ServerSettings from "../../serverSettings.ts";
import type { AcpRegistryLiveConfiguration } from "@hobotnica/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@hobotnica/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpRegistryRuntimeCoordinator from "@hobotnica/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import { ACP_SESSION_MODE_OPTION_ID } from "@hobotnica/provider-acp/server/sessionConfig";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  openAcpTestSession,
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { AcpRegistryAdapterV2Driver } from "@hobotnica/provider-acp-registry/server";
import {
  ACP_REGISTRY_PROVIDER,
  makeAcpRegistryAdapterV2,
  acpRegistryPromptFailure,
  acpRegistryProbeResult,
} from "@hobotnica/provider-acp-registry/testing";
import { threadFixture } from "../testkit/OrchestrationBuilders.ts";

const decodeAcpRegistryAdapterSettings = Schema.decodeUnknownEffect(
  AcpRegistryAdapterV2Driver.configSchema,
);

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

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
  const scriptPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
  );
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
    }) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Scope release gives the replay agent at most a second to exit, so the status
      // read below waits for the agent itself instead of racing its last write.
      const agentExits: Array<Effect.Effect<void>> = [];
      const childProcessSpawner = ChildProcessSpawner.make((command) =>
        spawner
          .spawn(command)
          .pipe(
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
      const instanceId = ProviderInstanceId.make("acp-registry-stored-picks");
      let published: AcpRegistryLiveConfiguration | undefined;
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings: yield* decodeAcpRegistryAdapterSettings({
          source: "local",
          commandPath: input.commandPath ?? "/opt/acp/bin/acp-agent",
          authMethodId: "test",
          customModels: input.customModels ?? [],
        }),
        environment: {},
        makeRuntime: makeAcpReplayRuntime({
          customModels: input.customModels,
          transcript,
          statusPath,
          scriptPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
          ),
          childProcessSpawner,
          fileSystem,
        }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerInjectedRuntimeCatalog,
            Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
              withForegroundStartup: (_startupKey, effect) => effect,
              getLiveConfiguration: () =>
                Effect.sync(() => Option.fromUndefinedOr(published ?? input.liveConfiguration)),
              publishLiveConfiguration: (_instanceId, configuration) =>
                Effect.sync(() => {
                  published = configuration;
                }),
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
      return { configurations, ...opened };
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
      const mockAgentPath = yield* (yield* Path.Path).fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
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
                    env: { T3_ACP_SESSION_LIFECYCLE: "1" },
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
});
