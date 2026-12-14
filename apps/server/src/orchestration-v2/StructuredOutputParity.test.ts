import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MAX_DELEGATED_RESULT_BYTES,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
} from "@hobotnica/contracts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { AcpProviderCapabilitiesV2 } from "@hobotnica/provider-acp/server/adapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { McpInvocationContext, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadMcpHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/claudeIdentity.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import { delegatedStructuredResult, outputInstructions } from "./runOutput.ts";
import {
  commands,
  providerThreadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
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
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const controller = controllers.get(profile.id)!;
          const key = `${profile.id}-${scenario}`;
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
            eventStore
              .read({ threadId, eventType: "run.output-submitted" })
              .pipe(Stream.runCollect);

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
          const delegatedTask = (yield* orchestrator.getThreadProjection(parentThreadId))
            .subagents[0]!;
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

          // Cleanly settle the parent turn so no open fibers or sessions remain across cases.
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
        }),
    );
  });
});
