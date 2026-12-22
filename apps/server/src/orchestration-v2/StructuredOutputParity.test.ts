import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MAX_DELEGATED_RESULT_BYTES,
  MessageId,
  type ModelSelection,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
} from "@hobotnica/contracts";
import { makeAcpRegistryAdapterV2 } from "@hobotnica/provider-acp-registry/testing";
import { AcpRegistrySettings } from "@hobotnica/provider-acp-registry/settings";
import * as AcpRegistryRuntimeCoordinator from "@hobotnica/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@hobotnica/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  type AcpAdapterV2RuntimeInput,
} from "@hobotnica/provider-acp/server/adapter";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import { DeepSeekDriver } from "@hobotnica/provider-deepseek/server";
import { GrokDriver } from "@hobotnica/provider-grok/server";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import {
  ACP_MCP_AUTHORIZATION_ENV,
  ACP_MCP_ENDPOINT_ENV,
  MCP_SERVER_ID,
} from "@hobotnica/shared/mcpIdentity";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/testing/replay";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpBody, HttpClient, HttpRouter, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { McpInvocationContext, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadMcpHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { makeAntigravityAcpRuntime } from "../provider/acp/AntigravityAcpSupport.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ModelManifestTestkit from "../provider/ModelManifest.testkit.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";
import { makeAntigravityAdapterV2 } from "./Adapters/AntigravityAdapterV2.ts";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import {
  CLAUDE_DEFAULT_INSTANCE_ID,
  CLAUDE_TEST_MODEL_SELECTION,
  DEFAULT_CLAUDE_SETTINGS,
  WAKE_NATIVE_SESSION,
  makeAssistantTextFrame,
  makeResultFrame,
  makeStubClaudeQuery,
  makeStubClaudeQueryRunner,
} from "./Adapters/ClaudeAdapterV2.testkit.ts";
import * as CodexAdapterV2 from "./Adapters/CodexAdapterV2.ts";
import {
  CODEX_DEFAULT_INSTANCE_ID,
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  DEFAULT_CODEX_SETTINGS,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  makeCodexReplayTurn,
  withConfigReads,
} from "./Adapters/CodexAdapterV2.testkit.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/claudeIdentity.ts";
import { CODEX_DRIVER_KIND, CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import { CODEX_THREAD_CONFIG } from "./Adapters/codexTurnStart.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import { makeMcpCredentials } from "./providerSession/mcpCredentials.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import { delegatedStructuredResult, outputInstructions } from "./runOutput.ts";
import {
  commands,
  providerThreadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import { GLM_PRODUCTION_FAILURES } from "./testkit/glmFailureFixtures.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

interface DriverProfile {
  readonly id: string;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly maxConcurrentDelegatedSessions?: number;
}

const AntigravityCapabilitiesV2: OrchestrationV2ProviderCapabilities = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
};

const GrokCapabilitiesV2: OrchestrationV2ProviderCapabilities = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: false,
  },
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    supportsSteeringByInterruptRestart: false,
  },
};

const DeepSeekCapabilitiesV2: OrchestrationV2ProviderCapabilities = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    supportsNativeResume: true,
    supportsSteeringByInterruptRestart: false,
  },
  runtimePolicy: { enforcement: "native" },
};

const DRIVER_PROFILES: ReadonlyArray<DriverProfile> = [
  {
    id: "codex",
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    capabilities: CodexProviderCapabilitiesV2,
  },
  {
    id: "claudeAgent",
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-4-6",
    capabilities: ClaudeProviderCapabilitiesV2,
  },
  {
    id: "antigravity",
    driver: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-2.5-pro",
    capabilities: AntigravityCapabilitiesV2,
  },
  {
    id: "acpRegistry",
    driver: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("acpRegistry-generic"),
    model: "acp-default",
    capabilities: AcpProviderCapabilitiesV2,
  },
  {
    id: "deepseek",
    driver: ProviderDriverKind.make("deepseek"),
    instanceId: ProviderInstanceId.make("deepseek"),
    model: "deepseek-reasoner",
    capabilities: DeepSeekCapabilitiesV2,
  },
  {
    id: "grok",
    driver: ProviderDriverKind.make("grok"),
    instanceId: ProviderInstanceId.make("grok"),
    model: "grok-4.6",
    capabilities: GrokCapabilitiesV2,
  },
  {
    id: "glm",
    driver: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("glm-acp"),
    model: "glm-4.7",
    capabilities: AcpProviderCapabilitiesV2,
    maxConcurrentDelegatedSessions: 3,
  },
];

const SCENARIOS = [
  "valid_submission",
  "rejected_then_corrected",
  "oversized_rejected",
  "cancelled_mid_turn",
  "turn_limit_auto_continuation",
] as const;

const PARITY_CASES = DRIVER_PROFILES.flatMap((profile) =>
  SCENARIOS.map((scenario) => ({ profile, scenario })),
);

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary"],
  properties: {
    verdict: { enum: ["approve", "changes"] },
    summary: { type: "string" },
  },
} as const;

interface RecordedTurn {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
}

interface ParityDriverController {
  readonly turnsFor: (threadId: ThreadId) => ReadonlyArray<RecordedTurn>;
  readonly interruptsFor: (threadId: ThreadId) => number;
  readonly onInterrupt: (threadId: ThreadId, handler: () => Effect.Effect<void>) => void;
  readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
}

function makeParityDriver(profile: DriverProfile): ParityDriverController {
  const turns: Array<RecordedTurn> = [];
  const interruptsByThread = new Map<ThreadId, number>();
  const interruptHandlers = new Map<ThreadId, () => Effect.Effect<void>>();
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId: profile.instanceId,
    driver: profile.driver,
    ...(profile.maxConcurrentDelegatedSessions === undefined
      ? {}
      : { maxConcurrentDelegatedSessions: profile.maxConcurrentDelegatedSessions }),
    getCapabilities: () => Effect.succeed(profile.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (session) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId: profile.instanceId,
          driver: profile.driver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver: profile.driver,
            providerInstanceId: profile.instanceId,
            status: "ready",
            cwd: session.runtimePolicy.cwd ?? "/workspace",
            model: profile.model,
            capabilities: profile.capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed(
              providerThreadFixture({
                id: ProviderThreadId.make(`provider-thread:${profile.id}:${threadId}`),
                driver: profile.driver,
                providerInstanceId: profile.instanceId,
                providerSessionId: session.providerSessionId,
                appThreadId: threadId,
                nativeThreadRef: {
                  driver: profile.driver,
                  nativeId: `native:${profile.id}:${threadId}`,
                  strength: "strong",
                },
                status: "idle",
                createdAt: now,
              }),
            ),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              const startedAt = yield* DateTime.now;
              turns.push({ turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver: profile.driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: (input) =>
            Effect.gen(function* () {
              const threadId = input.providerThread.appThreadId;
              if (threadId === null) return;
              interruptsByThread.set(threadId, (interruptsByThread.get(threadId) ?? 0) + 1);
              const handler = interruptHandlers.get(threadId);
              if (handler !== undefined) yield* handler();
            }),
          respondToRuntimeRequest: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };

  return {
    turnsFor: (threadId) => turns.filter((entry) => entry.turn.threadId === threadId),
    interruptsFor: (threadId) => interruptsByThread.get(threadId) ?? 0,
    onInterrupt: (threadId, handler) => {
      interruptHandlers.set(threadId, handler);
    },
    adapter,
  };
}

const controllers = new Map(
  DRIVER_PROFILES.map((profile) => [profile.id, makeParityDriver(profile)] as const),
);

const PARITY_PROJECT_ID = ProjectId.make("project:structured-output-parity");
const layerDatabase = SqliteTestkit.layerMemory;
const layerServerSettings = ServerSettings.layerTest({
  responseStreamingMode: "turn",
  projectSettingsOverrides: {
    [PARITY_PROJECT_ID]: {
      providerInstances: Object.fromEntries(
        DRIVER_PROFILES.map((profile) => [profile.instanceId, { enabled: true }]),
      ),
    },
  },
});
const layerCommandReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
const layerEventStore = EventStoreTestkit.layer.pipe(Layer.provide(layerDatabase));

const layerHarness = ProviderReplayHarness.layerWithRegistry(
  { name: "structured-output-parity" },
  ProviderAdapterRegistryTestkit.layerFromAdapters(
    [...controllers.values()].map((controller) => controller.adapter),
  ),
  {
    databaseLayer: layerDatabase,
    serverSettingsLayer: layerServerSettings,
    runEffectWorker: false,
    runContinuationWorker: true,
  },
);

const layerThreadManagement = ThreadManagementServiceTestkit.layer.pipe(
  Layer.provide(Layer.mergeAll(layerHarness, layerServerSettings, layerCommandReceipts)),
);

const layerMcpHandlers = McpToolAccess.HandlersLayer.layer(ThreadMcpHandlers.layer).pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagement,
      ProviderRegistryMock.layer(),
      Layer.mock(ThreadSearch.ThreadSearch)({}),
      NodeCrypto.layer,
    ),
  ),
);

const layerParityMatrix = Layer.mergeAll(
  layerHarness,
  layerEventStore,
  layerThreadManagement,
  layerMcpHandlers,
  NodeCrypto.layer,
);

const mcpScopeFor = (profile: DriverProfile, childThreadId: ThreadId): McpInvocationScope => ({
  environmentId: EnvironmentId.make("structured-output-parity"),
  requestNamespace: "structured-output-parity",
  thread: {
    threadId: childThreadId,
    providerSessionId: `session:${profile.id}:${childThreadId}`,
    providerInstanceId: profile.instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
});

const submitViaMcpTool = (profile: DriverProfile, childThreadId: ThreadId, json: string) =>
  Effect.gen(function* () {
    const toolkit = yield* ThreadToolkit;
    const chunk = yield* toolkit
      .handle("hobotnica_submit_output", { json })
      .pipe(Stream.unwrap, Stream.runCollect);
    const last = chunk.at(-1)!;
    return last.isFailure
      ? Result.fail(last.result as OrchestratorMcpFailure)
      : Result.succeed(last.result as { readonly runId: RunId });
  }).pipe(Effect.provideService(McpInvocationContext, mcpScopeFor(profile, childThreadId)));

const completeTurn = (
  profile: DriverProfile,
  recorded: RecordedTurn,
  status: "completed" | "failed" | "interrupted",
  options?: {
    readonly assistantText?: string;
    readonly failure?: OrchestrationV2ProviderFailure;
  },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerTurnId = ProviderTurnId.make(`provider-turn:${recorded.turn.attemptId}`);
    if (options?.assistantText !== undefined) {
      yield* Queue.offer(recorded.events, {
        type: "turn_item.updated",
        driver: profile.driver,
        turnItem: turnItemFixture({
          id: TurnItemId.make(`item:assistant:${recorded.turn.attemptId}`),
          type: "assistant_message",
          threadId: recorded.turn.threadId,
          runId: recorded.turn.runId,
          nodeId: recorded.turn.rootNodeId,
          providerThreadId: recorded.turn.providerThread.id,
          providerTurnId,
          ordinal: 1,
          status: "completed",
          title: "Assistant",
          messageId: MessageId.make(`msg:assistant:${recorded.turn.attemptId}`),
          text: options.assistantText,
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        }),
      });
    }
    yield* Queue.offer(recorded.events, {
      type: "provider_turn.updated",
      driver: profile.driver,
      providerTurn: {
        id: providerTurnId,
        providerThreadId: recorded.turn.providerThread.id,
        nodeId: recorded.turn.rootNodeId,
        runAttemptId: recorded.turn.attemptId,
        nativeTurnRef: null,
        ordinal: recorded.turn.providerTurnOrdinal,
        status,
        startedAt: now,
        completedAt: now,
      },
    });
    yield* Queue.offer(
      recorded.events,
      status === "failed"
        ? {
            type: "turn.terminal",
            driver: profile.driver,
            providerThreadId: recorded.turn.providerThread.id,
            providerTurnId,
            runOrdinal: recorded.turn.runOrdinal,
            failureItemOrdinal: 2,
            status: "failed",
            failure: options!.failure!,
            threadDisposition: "reusable",
          }
        : {
            type: "turn.terminal",
            driver: profile.driver,
            providerThreadId: recorded.turn.providerThread.id,
            providerTurnId,
            runOrdinal: recorded.turn.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          },
    );
  });

const beginDelegatedChild = (profile: DriverProfile, key: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const controller = controllers.get(profile.id)!;
    const parentThreadId = ThreadId.make(`thread:parity:parent:${key}`);
    const projectId = PARITY_PROJECT_ID;
    const modelSelection = { instanceId: profile.instanceId, model: profile.model };

    const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(predicate),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );

    const outputSubmittedEvents = (threadId: ThreadId) =>
      eventStore.read({ threadId, eventType: "run.output-submitted" }).pipe(Stream.runCollect);

    const drainAll = Effect.gen(function* () {
      while ((yield* worker.drain()) > 0) {
        // Drain chained outbox effects (e.g. subagent.stop -> thread.stop -> interrupt).
      }
    });

    // 1. Start parent thread and parent turn.
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make(`cmd:create-parent:${key}`),
        threadId: parentThreadId,
        projectId,
        title: `Parity ${key}`,
        modelSelection,
      }),
    );
    const parentRunning = yield* watch(
      (event) =>
        event.threadId === parentThreadId &&
        event.type === "provider-turn.updated" &&
        event.payload.status === "running",
    );
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make(`cmd:start-parent:${key}`),
        threadId: parentThreadId,
        messageId: MessageId.make(`msg:start-parent:${key}`),
        text: "Delegate structured review task",
      }),
    );
    yield* worker.drain();
    yield* Fiber.join(parentRunning);

    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    const parentRecorded = controller.turnsFor(parentThreadId)[0]!;

    // 2. Delegate a child task requesting structured output under OUTPUT_SCHEMA.
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`cmd:delegate:${key}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: `Evaluate parity case ${key}`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      outputSchema: OUTPUT_SCHEMA,
      maxAutoContinuations: 1,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const delegatedTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = delegatedTask.childThreadId!;

    const childRunning1 = yield* watch(
      (event) =>
        event.threadId === childThreadId &&
        event.type === "provider-turn.updated" &&
        event.payload.status === "running",
    );
    yield* worker.drain();
    yield* Fiber.join(childRunning1);

    const childProjection1 = yield* orchestrator.getThreadProjection(childThreadId);
    const childRun1 = childProjection1.runs[0]!;
    const childTurn1 = controller.turnsFor(childThreadId)[0]!;

    // Every driver must receive the structured-output instructions in its prompt text.
    assert.include(childTurn1.turn.message.text, outputInstructions(OUTPUT_SCHEMA));
    assert.equal(childRun1.delegatedTaskId, delegatedTask.id);
    assert.equal(childRun1.activeAttemptId, childTurn1.turn.attemptId);

    const settleChildTask = (status: "completed" | "failed" | "cancelled" | "interrupted") =>
      watch(
        (event) =>
          event.threadId === parentThreadId &&
          event.type === "subagent.updated" &&
          event.payload.id === delegatedTask.id &&
          event.payload.status === status,
      );

    const finishChildRun = (
      recorded: RecordedTurn,
      status: "completed" | "failed" | "interrupted",
      options?: {
        readonly assistantText?: string;
        readonly failure?: OrchestrationV2ProviderFailure;
      },
    ) =>
      Effect.gen(function* () {
        const runEnded = yield* watch(
          (event) =>
            event.threadId === childThreadId &&
            event.type === "run.updated" &&
            event.payload.id === recorded.turn.runId &&
            event.payload.status === status,
        );
        yield* completeTurn(profile, recorded, status, options);
        yield* Fiber.join(runEnded);
        yield* drainAll;
      });

    // Cleanly settle the parent turn so no open fibers or sessions remain across cases.
    const finishParent = Effect.gen(function* () {
      const parentDone = yield* watch(
        (event) =>
          event.threadId === parentThreadId &&
          event.type === "run.updated" &&
          event.payload.id === parentRun.id &&
          event.payload.status === "completed",
      );
      yield* completeTurn(profile, parentRecorded, "completed");
      yield* Fiber.join(parentDone);
      yield* drainAll;
    });
    return {
      finishParent,
      orchestrator,
      controller,
      key,
      parentThreadId,
      parentRun,
      parentRecorded,
      delegatedTask,
      childThreadId,
      childRun1,
      childTurn1,
      watch,
      drainAll,
      outputSubmittedEvents,
      settleChildTask,
      finishChildRun,
    };
  });

describe("cross-driver structured-output parity matrix", () => {
  it("covers all 6 registered built-in drivers plus the GLM registry flavor (35 combinations)", () => {
    const registered = BUILT_IN_DRIVERS.map((driver) => driver.driverKind).toSorted();
    const covered = [...new Set(DRIVER_PROFILES.map((profile) => profile.driver))].toSorted();
    assert.deepEqual(covered, registered);
    assert.lengthOf(DRIVER_PROFILES, 7);
    assert.isTrue(
      DRIVER_PROFILES.some((profile) => profile.id === "glm" && profile.driver === "acpRegistry"),
    );
    assert.lengthOf(PARITY_CASES, 35);
  });

  it.layer(layerParityMatrix)("driver x scenario matrix", (it) => {
    it.effect.each(PARITY_CASES)(
      "$profile.id ($profile.driver) :: $scenario",
      ({ profile, scenario }) =>
        Effect.gen(function* () {
          const {
            orchestrator,
            controller,
            key,
            parentThreadId,
            delegatedTask,
            childThreadId,
            childRun1,
            childTurn1,
            watch,
            drainAll,
            outputSubmittedEvents,
            settleChildTask,
            finishChildRun,
            finishParent,
          } = yield* beginDelegatedChild(profile, `${profile.id}-${scenario}`);

          switch (scenario) {
            case "valid_submission": {
              const expected = { verdict: "approve", summary: `valid-${profile.id}` };
              const submitted = yield* submitViaMcpTool(
                profile,
                childThreadId,
                JSON.stringify(expected),
              );
              assert.isTrue(Result.isSuccess(submitted));
              if (Result.isSuccess(submitted)) {
                assert.deepEqual(submitted.success, { runId: childRun1.id });
              }

              const taskSettled = yield* settleChildTask("completed");
              yield* finishChildRun(childTurn1, "completed", {
                assistantText: "Submitted structured verdict.",
              });
              yield* Fiber.join(taskSettled);

              const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
              const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
              const settled = parentAfter.subagents.find((row) => row.id === delegatedTask.id)!;
              const events = yield* outputSubmittedEvents(childThreadId);

              assert.lengthOf(events, 1);
              assert.equal(events[0]!.event.runId, childRun1.id);
              assert.deepEqual(childAfter.runs[0]!.output?.value, expected);
              assert.equal(childAfter.runs[0]!.activeAttemptId, childTurn1.turn.attemptId);
              assert.deepEqual(settled.structuredResult, {
                status: "accepted",
                sourceRunId: childRun1.id,
                value: expected,
              });
              break;
            }

            case "rejected_then_corrected": {
              const rejected = yield* submitViaMcpTool(
                profile,
                childThreadId,
                JSON.stringify({ verdict: "maybe", summary: "bad", extra: true }),
              );
              assert.isTrue(Result.isFailure(rejected));
              if (Result.isFailure(rejected)) {
                assert.equal(rejected.failure.code, "invalid_request");
                assert.include(rejected.failure.message, "does not match the schema");
              }
              assert.lengthOf(yield* outputSubmittedEvents(childThreadId), 0);
              assert.isUndefined(
                (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!.output,
              );

              const corrected = { verdict: "changes", summary: `corrected-${profile.id}` };
              const accepted = yield* submitViaMcpTool(
                profile,
                childThreadId,
                JSON.stringify(corrected),
              );
              assert.isTrue(Result.isSuccess(accepted));
              if (Result.isSuccess(accepted)) {
                assert.deepEqual(accepted.success, { runId: childRun1.id });
              }

              const taskSettled = yield* settleChildTask("completed");
              yield* finishChildRun(childTurn1, "completed", {
                assistantText: "Resubmitted valid structured verdict.",
              });
              yield* Fiber.join(taskSettled);

              const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
              const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
              const settled = parentAfter.subagents.find((row) => row.id === delegatedTask.id)!;
              const events = yield* outputSubmittedEvents(childThreadId);

              assert.lengthOf(events, 1);
              assert.equal(events[0]!.event.runId, childRun1.id);
              assert.deepEqual(childAfter.runs[0]!.output?.value, corrected);
              assert.equal(childAfter.runs[0]!.activeAttemptId, childTurn1.turn.attemptId);
              assert.deepEqual(settled.structuredResult, {
                status: "accepted",
                sourceRunId: childRun1.id,
                value: corrected,
              });
              break;
            }

            case "oversized_rejected": {
              const oversizedJson = JSON.stringify({
                verdict: "approve",
                summary: "x".repeat(MAX_DELEGATED_RESULT_BYTES),
              });
              const rejected = yield* submitViaMcpTool(profile, childThreadId, oversizedJson);
              assert.isTrue(Result.isFailure(rejected));
              if (Result.isFailure(rejected)) {
                assert.equal(rejected.failure.code, "invalid_request");
                assert.include(rejected.failure.message, String(MAX_DELEGATED_RESULT_BYTES));
              }
              assert.lengthOf(yield* outputSubmittedEvents(childThreadId), 0);

              const taskSettled = yield* settleChildTask("completed");
              yield* finishChildRun(childTurn1, "completed", {
                assistantText: "Completed without submitting a fitting structured output.",
              });
              yield* Fiber.join(taskSettled);

              const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
              const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
              const settled = parentAfter.subagents.find((row) => row.id === delegatedTask.id)!;

              assert.lengthOf(yield* outputSubmittedEvents(childThreadId), 0);
              assert.isUndefined(childAfter.runs[0]!.output);
              assert.equal(childAfter.runs[0]!.activeAttemptId, childTurn1.turn.attemptId);
              assert.deepEqual(settled.structuredResult, {
                status: "missing",
                sourceRunId: null,
              });
              break;
            }

            case "cancelled_mid_turn": {
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make(`cmd:stop-child:${key}`),
                threadId: childThreadId,
                runId: childRun1.id,
                holdQueue: true,
              });

              // A late submission racing after Stop is requested must be rejected and never stored.
              const lateSubmit = yield* submitViaMcpTool(
                profile,
                childThreadId,
                JSON.stringify({ verdict: "approve", summary: "late-after-stop" }),
              );
              assert.isTrue(Result.isFailure(lateSubmit));
              assert.lengthOf(yield* outputSubmittedEvents(childThreadId), 0);

              const taskSettled = yield* watch(
                (event) =>
                  event.threadId === parentThreadId &&
                  event.type === "subagent.updated" &&
                  event.payload.id === delegatedTask.id &&
                  (event.payload.status === "cancelled" || event.payload.status === "interrupted"),
              );
              const runInterrupted = yield* watch(
                (event) =>
                  event.threadId === childThreadId &&
                  event.type === "run.updated" &&
                  event.payload.id === childRun1.id &&
                  event.payload.status === "interrupted",
              );
              controller.onInterrupt(childThreadId, () =>
                completeTurn(profile, childTurn1, "interrupted"),
              );
              yield* drainAll;
              yield* Fiber.join(runInterrupted);
              yield* drainAll;
              yield* Fiber.join(taskSettled);
              assert.equal(controller.interruptsFor(childThreadId), 1);

              const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
              const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
              const settled = parentAfter.subagents.find((row) => row.id === delegatedTask.id)!;

              assert.lengthOf(yield* outputSubmittedEvents(childThreadId), 0);
              assert.isUndefined(childAfter.runs[0]!.output);
              assert.equal(childAfter.runs[0]!.activeAttemptId, childTurn1.turn.attemptId);
              assert.equal(childAfter.runs[0]!.delegatedTaskId, delegatedTask.id);
              assert.deepEqual(settled.structuredResult, {
                status: "missing",
                sourceRunId: null,
              });
              break;
            }

            case "turn_limit_auto_continuation": {
              const childRunning2 = yield* watch(
                (event) =>
                  event.threadId === childThreadId &&
                  event.type === "provider-turn.updated" &&
                  event.payload.status === "running" &&
                  event.payload.runAttemptId !== childTurn1.turn.attemptId,
              );
              yield* finishChildRun(childTurn1, "failed", {
                assistantText: "Made progress before hitting turn limit.",
                failure: {
                  class: "turn_limit_reached",
                  code: "max_turn_requests",
                  message: "Turn limit reached",
                  retryable: null,
                  turnLimit: { canContinueInSession: true, turnCount: 9, turnLimit: 9 },
                },
              });
              yield* drainAll;
              yield* Fiber.join(childRunning2);

              const childMid = yield* orchestrator.getThreadProjection(childThreadId);
              assert.lengthOf(childMid.runs, 2);
              const [run1, run2] = childMid.runs;
              const childTurn2 = controller.turnsFor(childThreadId)[1]!;

              assert.equal(run1!.status, "failed");
              assert.isUndefined(run1!.output);
              assert.equal(run1!.delegatedTaskId, delegatedTask.id);
              assert.equal(run2!.delegatedTaskId, delegatedTask.id);
              assert.equal(run2!.activeAttemptId, childTurn2.turn.attemptId);
              assert.notEqual(run2!.activeAttemptId, run1!.activeAttemptId);
              assert.include(childTurn2.turn.message.text, outputInstructions(OUTPUT_SCHEMA));

              // Before attempt 2 submits, neither attempt has an output -> explicit missing status.
              assert.deepEqual(delegatedStructuredResult(delegatedTask.id, childMid.runs), {
                status: "missing",
                sourceRunId: null,
              });

              const expected = { verdict: "approve", summary: `continued-${profile.id}` };
              const submitted = yield* submitViaMcpTool(
                profile,
                childThreadId,
                JSON.stringify(expected),
              );
              assert.isTrue(Result.isSuccess(submitted));
              if (Result.isSuccess(submitted)) {
                assert.deepEqual(submitted.success, { runId: run2!.id });
              }

              const taskSettled = yield* settleChildTask("completed");
              yield* finishChildRun(childTurn2, "completed", {
                assistantText: "Finished after automatic turn-limit continuation.",
              });
              yield* Fiber.join(taskSettled);

              const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
              const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
              const settled = parentAfter.subagents.find((row) => row.id === delegatedTask.id)!;
              const events = yield* outputSubmittedEvents(childThreadId);

              assert.lengthOf(events, 1);
              assert.equal(events[0]!.event.runId, run2!.id);
              assert.isUndefined(childAfter.runs[0]!.output);
              assert.deepEqual(childAfter.runs[1]!.output?.value, expected);
              assert.deepEqual(settled.structuredResult, {
                status: "accepted",
                sourceRunId: run2!.id,
                value: expected,
              });
              break;
            }
          }

          yield* finishParent;
        }),
    );
  });
});

// Production adapters: each built-in driver (and GLM's registry flavor) runs the child's real
// orchestrator turn input against its own deterministic transport, so the MCP credential the
// provider receives and the turn-limit evidence it reports come from production code.

type TurnTerminal = Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>;

/** How the native provider ends the turn: a normal end, or its own turn/request cap. */
type NativeStop = "end_turn" | "turn_limit";

/** What the provider's transport received: the Hobotnica MCP server and the prompt. */
interface ProviderObservation {
  readonly endpoint: string | undefined;
  readonly authorization: string | undefined;
  readonly promptText: string;
}

interface RealAdapterRun {
  readonly terminal: TurnTerminal;
  readonly observed: ProviderObservation;
}

interface RealAdapterInput {
  readonly profile: DriverProfile;
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly stop: NativeStop;
  /** ACP only: whether the agent advertises `loadSession` and `session/resume`. */
  readonly resumable: boolean;
}

const runTurnOnAdapter = Effect.fnUntraced(function* (input: {
  readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly afterStart?: Effect.Effect<void>;
}) {
  const { turn, modelSelection, runtimePolicy } = input;
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const session = yield* input.adapter.openSession({
    threadId: turn.threadId,
    providerSessionId: ProviderSessionId.make(`real-session:${turn.threadId}`),
    modelSelection,
    runtimePolicy,
  });
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const providerThread = yield* session.ensureThread({
    threadId: turn.threadId,
    modelSelection,
    runtimePolicy,
  });
  yield* session.startTurn({ ...turn, providerThread, modelSelection, runtimePolicy });
  if (input.afterStart !== undefined) yield* input.afterStart;
  while (true) {
    const event = yield* Queue.take(events);
    if (event.type === "turn.terminal") return event;
  }
});

interface AcpMcpServerFrame {
  readonly name?: string;
  readonly url?: string;
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

/**
 * A minimal ACP v1 agent each ACP-family driver launches as its own agent process, so the
 * driver's production launch and process ownership run unchanged. PARITY_ACP_RESUMABLE toggles
 * the `loadSession` and `session/resume` capabilities the adapter negotiates continuation from;
 * PARITY_ACP_STOP picks how the agent ends each prompt.
 */
const PARITY_ACP_AGENT = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("1.0.0\\n");
  process.exit(0);
}
const env = process.env;
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const frame = JSON.parse(line);
  if (typeof frame.method !== "string") return;
  appendFileSync(env.PARITY_ACP_LOG, JSON.stringify({ method: frame.method, params: frame.params }) + "\\n");
  if (frame.id === undefined) return;
  const model = env.PARITY_ACP_MODEL;
  const configOptions = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [{ value: model, name: model }],
    },
  ];
  switch (frame.method) {
    case "initialize":
      return send({
        id: frame.id,
        result: {
          protocolVersion: 1,
          authMethods: [],
          agentCapabilities: {
            mcpCapabilities: { http: true },
            ...(env.PARITY_ACP_RESUMABLE === "1"
              ? { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }
              : {}),
          },
        },
      });
    case "session/new":
      return send({
        id: frame.id,
        result: {
          sessionId: "parity-session",
          configOptions,
          models: { currentModelId: model, availableModels: [{ modelId: model, name: model }] },
        },
      });
    case "session/set_config_option":
      return send({ id: frame.id, result: { configOptions } });
    case "session/prompt":
      return send({
        id: frame.id,
        result: { stopReason: env.PARITY_ACP_STOP === "turn_limit" ? "max_turn_requests" : "end_turn" },
      });
    default:
      return send({ id: frame.id, result: {} });
  }
});
`;

/**
 * DeepSeek's shared pool admits sessions through dsh's policy plugin on fd 3, which only the
 * package's dsh fixture speaks. This proxy runs that fixture with the same toggles as the parity
 * agent: it logs requests, withholds `session/resume`, and turns prompt stops into turn limits.
 */
const PARITY_DSH_PROXY = `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const env = process.env;
if (process.argv.includes("--version")) {
  process.stdout.write("0.2.2-rc.5\\n");
  process.exit(0);
}
const child = spawn(process.execPath, [env.PARITY_DSH_FIXTURE, ...process.argv.slice(2)], {
  stdio: ["pipe", "pipe", "inherit", 3],
});
const pending = new Map();
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() !== "") {
    const frame = JSON.parse(line);
    if (typeof frame.method === "string") {
      appendFileSync(env.PARITY_ACP_LOG, JSON.stringify({ method: frame.method, params: frame.params }) + "\\n");
      if (frame.id !== undefined) pending.set(frame.id, frame.method);
    }
  }
  child.stdin.write(line + "\\n");
});
process.stdin.on("end", () => child.stdin.end());
createInterface({ input: child.stdout }).on("line", (line) => {
  const frame = JSON.parse(line);
  const method = frame.method === undefined ? pending.get(frame.id) : undefined;
  if (method === "initialize" && env.PARITY_ACP_RESUMABLE !== "1") {
    delete frame.result.agentCapabilities.sessionCapabilities.resume;
  }
  if (method === "session/prompt" && env.PARITY_ACP_STOP === "turn_limit" && frame.result) {
    frame.result.stopReason = "max_turn_requests";
  }
  process.stdout.write(JSON.stringify(frame) + "\\n");
});
child.on("exit", (code) => process.exit(code ?? 0));
`;

const decodeAcpLogLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ method: Schema.String, params: Schema.Unknown })),
);

/** The MCP server and prompt the agent process received, from its request log. */
const acpObservation = (log: string): ProviderObservation => {
  const requests = log
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => decodeAcpLogLine(line));
  const setup = requests.find(
    ({ method }) =>
      method === "session/new" || method === "session/load" || method === "session/resume",
  );
  const servers =
    (setup?.params as { readonly mcpServers?: ReadonlyArray<AcpMcpServerFrame> } | undefined)
      ?.mcpServers ?? [];
  const server = servers.find(({ name }) => name === MCP_SERVER_ID);
  const env = (name: string) => server?.env?.find((entry) => entry.name === name)?.value;
  const header = server?.headers?.find(
    (entry) => entry.name.toLowerCase() === "authorization",
  )?.value;
  const promptText = requests
    .filter(({ method }) => method === "session/prompt")
    .flatMap(({ params }) => {
      const prompt = (params as { readonly prompt?: ReadonlyArray<unknown> }).prompt ?? [];
      return prompt.flatMap((block) =>
        typeof block === "object" &&
        block !== null &&
        Reflect.get(block, "type") === "text" &&
        typeof Reflect.get(block, "text") === "string"
          ? [Reflect.get(block, "text") as string]
          : [],
      );
    })
    .join("\n");
  return {
    endpoint: server?.url ?? env(ACP_MCP_ENDPOINT_ENV),
    authorization: header ?? env(ACP_MCP_AUTHORIZATION_ENV),
    promptText,
  };
};

const layerAcpDriverServices = Layer.mergeAll(
  IdAllocator.layer,
  ModelManifestTestkit.layerTest,
  ProviderContinuationRequests.layer,
  AcpRegistryRuntimeCoordinator.layer,
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
    resolve: () => Effect.die("the parity matrix injects local agents"),
  }),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  TestProviderHost.layer({ runBackgroundWork: false }),
).pipe(Layer.provideMerge(layerNodePlatform));

const decodeAcpRegistrySettings = Schema.decodeUnknownEffect(AcpRegistrySettings);

/** Builds the production adapter of an ACP-family driver over the parity agent at `agentPath`. */
const makeAcpFamilyAdapter = Effect.fnUntraced(function* (
  profile: DriverProfile,
  agentPath: string,
  agentEnv: Readonly<Record<string, string>>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const instanceEnvironment = Object.entries(agentEnv).map(([name, value]) => ({
    name: ProviderInstanceEnvironmentVariableName.make(name),
    value,
    sensitive: false,
  }));
  const injectedRuntime = (input: AcpAdapterV2RuntimeInput) =>
    AcpSessionRuntime.make({
      ...input,
      spawn: { command: agentPath, args: [], env: { ...input.processEnvironment, ...agentEnv } },
    });
  switch (profile.id) {
    case "antigravity": {
      const random = yield* SecureRandom.SecureRandom;
      return yield* makeAntigravityAdapterV2({
        instanceId: profile.instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: { command: agentPath, args: [], cwd: input.cwd, env: agentEnv },
          }).pipe(Effect.provideService(SecureRandom.SecureRandom, random)),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
    }
    case "acpRegistry":
    case "glm":
      return yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId: profile.instanceId,
        // GLM is recognized by its agent command, exactly as a configured GLM instance is.
        settings: yield* decodeAcpRegistrySettings({
          source: "local",
          commandPath: profile.id === "glm" ? "/opt/glm/bin/glm" : "/opt/bin/other-agent",
        }),
        environment: {},
        makeRuntime: injectedRuntime,
      });
    case "deepseek": {
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "parity-dsh-home-" });
      const created = yield* DeepSeekDriver.create({
        instanceId: profile.instanceId,
        displayName: undefined,
        enabled: true,
        config: {
          ...DeepSeekDriver.defaultConfig(),
          enabled: true,
          binaryPath: agentPath,
          dshHomePath: home,
        },
        environment: [
          {
            name: ProviderInstanceEnvironmentVariableName.make("DEEPSEEK_API_KEY"),
            value: "fixture",
            sensitive: true,
          },
          ...instanceEnvironment,
        ],
      });
      return created.orchestrationAdapter;
    }
    case "grok": {
      const created = yield* GrokDriver.create({
        instanceId: profile.instanceId,
        displayName: undefined,
        enabled: true,
        config: { ...GrokDriver.defaultConfig(), binaryPath: agentPath },
        environment: instanceEnvironment,
      });
      return created.orchestrationAdapter;
    }
  }
  return yield* Effect.die(`${profile.id} is not an ACP-family driver`);
});

const runAcpFamilyTurn = Effect.fnUntraced(
  function* ({ profile, turn, stop, resumable }: RealAdapterInput) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "parity-acp-agent-" });
    const deepseek = profile.id === "deepseek";
    const agentPath = path.join(directory, deepseek ? "dsh" : "parity-acp-agent.mjs");
    const logPath = path.join(directory, "requests.ndjson");
    yield* fileSystem.writeFileString(agentPath, deepseek ? PARITY_DSH_PROXY : PARITY_ACP_AGENT);
    yield* fileSystem.chmod(agentPath, 0o755);
    yield* fileSystem.writeFileString(logPath, "");
    // The dsh fixture's catalog names its models this way.
    const model = deepseek ? "model-one" : profile.model;
    const adapter = yield* makeAcpFamilyAdapter(profile, agentPath, {
      PARITY_ACP_LOG: logPath,
      PARITY_ACP_MODEL: model,
      PARITY_ACP_RESUMABLE: resumable ? "1" : "0",
      PARITY_ACP_STOP: stop,
      ...(deepseek
        ? {
            PARITY_DSH_FIXTURE: yield* path.fromFileUrl(
              new URL(
                "./server/testFixtures/dsh.mjs",
                import.meta.resolve("@hobotnica/provider-deepseek/server"),
              ),
            ),
          }
        : {}),
    });
    const terminal = yield* runTurnOnAdapter({
      adapter,
      turn,
      modelSelection: { instanceId: profile.instanceId, model },
      runtimePolicy: turn.runtimePolicy,
    });
    return {
      terminal,
      observed: acpObservation(yield* fileSystem.readFileString(logPath)),
    } satisfies RealAdapterRun;
  },
  Effect.orDie,
  Effect.provide(layerAcpDriverServices),
);

const runClaudeTurn = Effect.fnUntraced(
  function* ({ turn, stop }: RealAdapterInput) {
    const fileSystem = yield* FileSystem.FileSystem;
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const offered: Array<SDKUserMessage> = [];
    let openedMcpServers: unknown;
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CLAUDE_SETTINGS,
      environment: {},
      attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "parity-claude-" }),
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      continuationRequests: { offer: () => Effect.void },
      queryRunner: makeStubClaudeQueryRunner({
        allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
        open: (input) =>
          Effect.sync(() => {
            openedMcpServers = input.options.mcpServers;
            return makeStubClaudeQuery({
              messages: Stream.fromQueue(sdkMessages),
              offer: (message) =>
                Effect.sync(() => {
                  offered.push(message);
                }),
            });
          }),
      }),
    });
    const terminal = yield* runTurnOnAdapter({
      adapter,
      turn,
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy: turn.runtimePolicy,
      afterStart: Queue.offerAll(sdkMessages, [
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-00000000a101",
          text: "Made progress.",
        }),
        stop === "turn_limit"
          ? makeResultFrame({
              uuid: "00000000-0000-4000-8000-00000000a102",
              result: "",
              subtype: "error_max_turns",
              isError: true,
              numTurns: 9,
              terminalReason: "max_turns",
            })
          : makeResultFrame({ uuid: "00000000-0000-4000-8000-00000000a102", result: "Done." }),
      ]).pipe(Effect.asVoid),
    });
    const server = Reflect.get(Object(openedMcpServers), MCP_SERVER_ID) as
      | { readonly url?: string; readonly headers?: Record<string, string> }
      | undefined;
    const content = offered[0]?.message.content;
    const promptText =
      typeof content === "string"
        ? content
        : (content ?? [])
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n");
    return {
      terminal,
      observed: {
        endpoint: server?.url,
        authorization: server?.headers?.Authorization,
        promptText,
      },
    } satisfies RealAdapterRun;
  },
  Effect.orDie,
  Effect.provide(Layer.mergeAll(IdAllocator.layer, layerNodePlatform)),
);

const runCodexTurn = Effect.fnUntraced(
  function* ({ turn, stop }: RealAdapterInput) {
    const nativeThreadId = `codex-parity:${turn.threadId}`;
    const nativeTurnId = `codex-parity-turn:${turn.threadId}`;
    const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
    // Codex has no turn cap; its native stop is a failed turn it reports itself.
    const failure = { message: "Codex stopped this turn.", codexErrorInfo: "other" };
    const transcript = makeCodexReplayTranscript({
      scenario: `structured-output-parity-${stop}`,
      entries: [
        // A delegated child starts its Codex thread as a subagent thread.
        ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: turn.message.text }).map(
          (entry) =>
            entry.type === "expect_outbound" &&
            entry.label === "thread/start" &&
            Predicate.isObject(entry.frame)
              ? {
                  ...entry,
                  frame: {
                    ...entry.frame,
                    params: { config: CODEX_THREAD_CONFIG, threadSource: "subagent" },
                  },
                }
              : entry,
        ),
        {
          type: "emit_inbound",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn:
                stop === "turn_limit"
                  ? {
                      ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                      error: failure,
                    }
                  : makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        },
      ],
    });
    const driver = yield* CodexReplay.makeReplayDriver(
      withConfigReads(transcript, turn.appThread.title),
    );
    const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CODEX_SETTINGS,
      environment: {},
      clientFactory: {
        open: (openInput) =>
          Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: CODEX_DRIVER_KIND,
                  providerSessionId: openInput.providerSessionId,
                  cause,
                }),
            ),
            Effect.flatMap((context) =>
              Effect.service(CodexClient.CodexAppServerClient).pipe(
                Effect.map((client): CodexClient.CodexAppServerClient["Service"] => ({
                  ...client,
                  // The replay matches frames exactly; the injected instructions are not under test.
                  request: (method, params) =>
                    Effect.sync(() => {
                      requests.push({ method, params });
                    }).pipe(
                      Effect.andThen(
                        client.request(
                          method,
                          method === "turn/start" && Predicate.isObject(params)
                            ? (Struct.omit(params, ["additionalContext"]) as typeof params)
                            : params,
                        ),
                      ),
                    ),
                })),
                Effect.provide(context),
              ),
            ),
          ),
      },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(transcript.scenario).pipe(
        Effect.orDie,
      ),
      continuationRequests: { offer: () => Effect.void },
    });
    const terminal = yield* runTurnOnAdapter({
      adapter,
      turn,
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
    });
    const threadStart = requests.find(({ method }) => method === "thread/start")?.params as
      | { readonly config?: Record<string, unknown> }
      | undefined;
    const server = threadStart?.config?.[`mcp_servers.${MCP_SERVER_ID}`] as
      | { readonly url?: string; readonly http_headers?: Record<string, string> }
      | undefined;
    const turnStart = requests.find(({ method }) => method === "turn/start")?.params as
      | { readonly input?: ReadonlyArray<{ readonly type: string; readonly text?: string }> }
      | undefined;
    return {
      terminal,
      observed: {
        endpoint: server?.url,
        authorization: server?.http_headers?.Authorization,
        promptText: (turnStart?.input ?? []).map((block) => block.text ?? "").join("\n"),
      },
    } satisfies RealAdapterRun;
  },
  Effect.orDie,
  Effect.provide(Layer.mergeAll(IdAllocator.layer, layerNodePlatform)),
);

const REAL_ADAPTERS: Record<
  string,
  (
    input: RealAdapterInput,
  ) => Effect.Effect<RealAdapterRun, never, McpProviderSessions.McpProviderSessions | Scope.Scope>
> = {
  codex: runCodexTurn,
  claudeAgent: runClaudeTurn,
  antigravity: runAcpFamilyTurn,
  acpRegistry: runAcpFamilyTurn,
  deepseek: runAcpFamilyTurn,
  grok: runAcpFamilyTurn,
  glm: runAcpFamilyTurn,
};

const ACP_FAMILY = new Set(["antigravity", "acpRegistry", "deepseek", "grok", "glm"]);

const layerMcpSessionRegistry = McpSessionRegistry.layer.pipe(
  Layer.provide(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("structured-output-parity")),
    }),
  ),
  Layer.provide(layerNodePlatform),
);

/** Hobotnica's real `/mcp` transport and auth middleware, serving the thread toolkit. */
const layerMcpEndpoint = HttpRouter.serve(
  McpHttpServer.layerMcpTransport(McpHttpServer.layerThreadToolkit),
  { disableListenLog: true, disableLogger: true },
).pipe(
  Layer.provide(
    Layer.mergeAll(
      layerHarness,
      layerServerSettings,
      layerThreadManagement,
      layerMcpSessionRegistry,
      ProviderRegistryMock.layer(),
      Layer.mock(ThreadSearch.ThreadSearch)({}),
      layerNodePlatform,
    ),
  ),
);

const layerRealAdapterParity = Layer.mergeAll(
  layerParityMatrix,
  layerServerSettings,
  layerMcpSessionRegistry,
  layerMcpEndpoint,
).pipe(Layer.provideMerge(NodeHttpServer.layerTest));

/** Calls `hobotnica_submit_output` on `/mcp` as a provider would, with its bearer as received. */
const callSubmitOutput = Effect.fnUntraced(function* (
  authorization: string | undefined,
  json: string,
) {
  const http = yield* HttpClient.HttpClient;
  const response = yield* http.post("/mcp", {
    headers: {
      ...(authorization === undefined ? {} : { authorization }),
      accept: "application/json, text/event-stream",
      "mcp-method": "tools/call",
      "mcp-name": "hobotnica_submit_output",
      "mcp-protocol-version": "2026-07-28",
    },
    body: HttpBody.text(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "hobotnica_submit_output",
          arguments: { json },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "parity-provider", version: "1" },
          },
        },
      }),
      "application/json",
    ),
  });
  const text = yield* response.text;
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  const body =
    response.status === 200
      ? (JSON.parse(data.length > 0 ? data : text) as {
          readonly result?: { readonly isError?: boolean; readonly structuredContent?: unknown };
        })
      : undefined;
  return { status: response.status, result: body?.result };
});

const corruptBearer = (authorization: string) =>
  `${authorization.slice(0, -1)}${authorization.endsWith("A") ? "B" : "A"}`;

describe("production adapter parity (credentials and continuation)", () => {
  it("drives a real production adapter for every built-in driver plus GLM", () => {
    assert.deepEqual(
      Object.keys(REAL_ADAPTERS).toSorted(),
      DRIVER_PROFILES.map((profile) => profile.id).toSorted(),
    );
  });

  it.layer(layerRealAdapterParity)("issued child credentials", (it) => {
    it.effect.each(DRIVER_PROFILES)(
      "$id hands the provider the issued child bearer and outputInstructions, which /mcp accepts",
      (profile) =>
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const {
            orchestrator,
            controller,
            parentThreadId,
            delegatedTask,
            childThreadId,
            childRun1,
            childTurn1,
            outputSubmittedEvents,
            settleChildTask,
            finishChildRun,
            finishParent,
          } = yield* beginDelegatedChild(profile, `real-credential-${profile.id}`);

          // ProviderSessionManager's own preparation issues the child's credential.
          const credentials = yield* makeMcpCredentials({
            options: {},
            registry: yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
              Effect.provide(
                ProviderAdapterRegistryTestkit.layerFromAdapters([controller.adapter]),
              ),
            ),
            mcpSessionRegistry: yield* McpSessionRegistry.McpSessionRegistry,
            mcpSessions,
            serverSettings: Option.some(yield* ServerSettings.ServerSettingsService),
            projectService: Option.none(),
            projectionStore: yield* ProjectionStore.ProjectionStoreV2,
            pullRequests: Option.none(),
          });
          const prepared = yield* credentials.prepareMcpSession(
            childThreadId,
            profile.instanceId,
            undefined,
          );
          assert.isTrue(prepared.issued);
          const issued = (yield* mcpSessions.read(childThreadId))!;
          const address = (yield* HttpServer.HttpServer).address;
          assert.isTrue(NetAddress.isInetAddress(address));
          assert.equal(
            issued.endpoint,
            `http://127.0.0.1:${NetAddress.isInetAddress(address) ? address.port : 0}/mcp`,
          );

          const run = yield* REAL_ADAPTERS[profile.id]!({
            profile,
            turn: childTurn1.turn,
            stop: "end_turn",
            resumable: true,
          });
          assert.equal(run.terminal.status, "completed");
          assert.equal(run.observed.endpoint, issued.endpoint);
          assert.equal(run.observed.authorization, issued.authorizationHeader);
          assert.include(run.observed.promptText, outputInstructions(OUTPUT_SCHEMA));
          const bearer = run.observed.authorization!;

          const expected = { verdict: "approve", summary: `real-${profile.id}` };
          const json = JSON.stringify(expected);
          assert.equal((yield* callSubmitOutput(undefined, json)).status, 401);
          assert.equal((yield* callSubmitOutput(corruptBearer(bearer), json)).status, 401);
          assert.lengthOf(yield* outputSubmittedEvents(childThreadId), 0);

          const accepted = yield* callSubmitOutput(bearer, json);
          assert.equal(accepted.status, 200);
          assert.notEqual(accepted.result?.isError, true);
          assert.deepEqual(accepted.result?.structuredContent, { runId: childRun1.id });
          const events = yield* outputSubmittedEvents(childThreadId);
          assert.lengthOf(events, 1);
          assert.equal(events[0]!.event.runId, childRun1.id);

          // Releasing the session revokes the bearer the provider still holds.
          yield* credentials.clearMcpSession(childThreadId);
          assert.equal((yield* callSubmitOutput(bearer, json)).status, 401);
          assert.lengthOf(yield* outputSubmittedEvents(childThreadId), 1);

          const taskSettled = yield* settleChildTask("completed");
          yield* finishChildRun(childTurn1, "completed", { assistantText: "Submitted." });
          yield* Fiber.join(taskSettled);
          const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (row) => row.id === delegatedTask.id,
          )!;
          assert.deepEqual(settled.structuredResult, {
            status: "accepted",
            sourceRunId: childRun1.id,
            value: expected,
          });
          yield* finishParent;
        }),
    );
  });

  const CONTINUATION_CASES = DRIVER_PROFILES.flatMap((profile) =>
    ACP_FAMILY.has(profile.id)
      ? [
          { profile, resumable: true, continues: true },
          { profile, resumable: false, continues: false },
        ]
      : [{ profile, resumable: true, continues: profile.id === "claudeAgent" }],
  );

  it.layer(layerRealAdapterParity)("native stops and continuation eligibility", (it) => {
    it.effect.each(CONTINUATION_CASES)(
      "$profile.id (agent resumable: $resumable) continues automatically: $continues",
      ({ profile, resumable, continues }) =>
        Effect.gen(function* () {
          const {
            orchestrator,
            controller,
            watch,
            drainAll,
            parentThreadId,
            delegatedTask,
            childThreadId,
            childTurn1,
            settleChildTask,
            finishChildRun,
            finishParent,
          } = yield* beginDelegatedChild(
            profile,
            `real-continuation-${profile.id}-${resumable ? "resumable" : "fixed"}`,
          );
          const run = yield* REAL_ADAPTERS[profile.id]!({
            profile,
            turn: childTurn1.turn,
            stop: "turn_limit",
            resumable,
          });
          assert.equal(run.terminal.status, "failed");
          const failure = run.terminal.failure!;
          if (profile.id === "codex") {
            assert.notEqual(failure.class, "turn_limit_reached");
          } else {
            assert.equal(failure.class, "turn_limit_reached");
            assert.equal(failure.turnLimit?.canContinueInSession, continues);
          }
          if (profile.id === "glm" && !resumable) {
            // GLM's agent advertises neither, so this is its production turn-limit report.
            assert.deepEqual(failure, GLM_PRODUCTION_FAILURES.turnLimit);
          }

          // The orchestrator receives exactly what the production adapter reported.
          const childRunning2 = yield* watch(
            (event) =>
              event.threadId === childThreadId &&
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.runAttemptId !== childTurn1.turn.attemptId,
          );
          yield* finishChildRun(childTurn1, "failed", {
            assistantText: "Made progress before the native stop.",
            failure,
          });
          yield* drainAll;

          if (continues) {
            yield* Fiber.join(childRunning2);
            const childTurn2 = controller.turnsFor(childThreadId)[1]!;
            assert.include(childTurn2.turn.message.text, outputInstructions(OUTPUT_SCHEMA));
            const childMid = yield* orchestrator.getThreadProjection(childThreadId);
            assert.lengthOf(childMid.runs, 2);
            assert.equal(childMid.runs[1]!.delegatedTaskId, delegatedTask.id);

            const taskSettled = yield* settleChildTask("completed");
            yield* finishChildRun(childTurn2, "completed", { assistantText: "Finished." });
            yield* Fiber.join(taskSettled);
          } else {
            yield* Fiber.interrupt(childRunning2);
            const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (row) => row.id === delegatedTask.id,
            )!;
            assert.notEqual(task.autoResumePending, true);
            if (profile.id === "codex") {
              assert.isUndefined(task.pause);
              assert.equal(task.status, "failed");
            } else {
              assert.equal(task.workState, "paused");
              assert.equal(task.pause?.canContinueInSession, false);
            }
            assert.lengthOf((yield* orchestrator.getThreadProjection(childThreadId)).runs, 1);
            assert.lengthOf(controller.turnsFor(childThreadId), 1);
          }
          yield* finishParent;
        }),
    );
  });
});
