import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "@effect/vitest";
import {
  CommandId,
  EventId,
  EnvironmentId,
  type OrchestrationV2Run,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type OrchestratorMcpWaveStatusResult,
  OrchestratorMcpTaskStatusResult,
  OrchestrationV2WaveSeat,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderFailure,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";
import { McpInvocationContext, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { layerInProcessMcpServer } from "../mcp/McpHttpServer.testkit.ts";
import { callToolResultBytes } from "../mcp/orchestrator/resultFormat.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreReadError } from "./projection/errors.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  commands,
  events,
  messageFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import { makeDelegatedTaskLifecycleOracle } from "./testkit/delegatedTaskLifecycleOracle.ts";
import { makeStubAdapter } from "../testUtils/layers.ts";

export const lifecycleOracle = makeDelegatedTaskLifecycleOracle();

// The agent-facing text of an automatic continuation, pinned here rather than imported.
export const AUTO_CONTINUATION_PROMPT =
  "You reached the request limit for one turn. Finish the remaining work with as few tool calls as you can, then reply with your final report. If you cannot finish, report what is done and what remains.";

export const encodeCapabilities = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const instanceId = ProviderInstanceId.make("codex");
export const modelSelection = { instanceId, model: "gpt-5.4" };
export const decodeSeatTarget = Schema.decodeEffect(
  Schema.fromJsonString(
    OrchestrationV2WaveSeat.mapFields(({ brief: _brief, ...target }) => target),
  ),
);
export const altInstanceId = ProviderInstanceId.make("claudeAgent");
export const adapter = makeStubAdapter(
  "Wave tests settle recorded runs without provider processes",
);
export const altAdapter = {
  ...adapter,
  instanceId: altInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

export const readOnlyInstanceId = ProviderInstanceId.make("read-only-pool");
export const readOnlyAdapter = {
  ...adapter,
  instanceId: readOnlyInstanceId,
  maxConcurrentDelegatedSessions: 128,
  defaultReadOnlyForResearchDelegates: true,
} as ProviderAdapter.ProviderAdapterV2["Service"];

export const glmInstanceId = ProviderInstanceId.make("glm-acp");
export const glmAdapter = {
  ...adapter,
  instanceId: glmInstanceId,
  driver: ProviderDriverKind.make("acpRegistry"),
  maxConcurrentDelegatedSessions: 3,
} as ProviderAdapter.ProviderAdapterV2["Service"];

export const admissionInstanceId = ProviderInstanceId.make("admission-pool");
export const admissionAdapter = {
  ...adapter,
  instanceId: admissionInstanceId,
  maxConcurrentDelegatedSessions: 4,
} as ProviderAdapter.ProviderAdapterV2["Service"];

export const nestedInstanceId = ProviderInstanceId.make("nested-pool");
export const nestedAdapter = {
  ...admissionAdapter,
  instanceId: nestedInstanceId,
} as ProviderAdapter.ProviderAdapterV2["Service"];

export const swarmCodexInstanceId = ProviderInstanceId.make("swarm-codex");
export const swarmClaudeInstanceId = ProviderInstanceId.make("swarm-claude");
export const swarmAntigravityInstanceId = ProviderInstanceId.make("swarm-antigravity");
export const swarmCodexAdapter = {
  ...adapter,
  instanceId: swarmCodexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  maxConcurrentDelegatedSessions: 32,
} as ProviderAdapter.ProviderAdapterV2["Service"];
export const swarmClaudeAdapter = {
  ...adapter,
  instanceId: swarmClaudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  maxConcurrentDelegatedSessions: 32,
} as ProviderAdapter.ProviderAdapterV2["Service"];
export const swarmAntigravityAdapter = {
  ...adapter,
  instanceId: swarmAntigravityInstanceId,
  driver: ProviderDriverKind.make("antigravity"),
  maxConcurrentDelegatedSessions: 32,
} as ProviderAdapter.ProviderAdapterV2["Service"];

export const database = SqliteTestkit.layerMemory;
export const settingsLayer = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false });
const adapters = ProviderAdapterRegistryTestkit.layerFromAdapters([
  adapter,
  altAdapter,
  readOnlyAdapter,
  admissionAdapter,
  nestedAdapter,
  swarmCodexAdapter,
  swarmClaudeAdapter,
  swarmAntigravityAdapter,
]);
const harness = ProviderReplayHarness.layerWithRegistry({ name: "durable-wave" }, adapters, {
  databaseLayer: database,
  runEffectWorker: false,
  serverSettingsLayer: settingsLayer,
  wrapProjectionStore: lifecycleOracle.wrapProjectionStore,
});

/** A fresh runtime over the live stores, with one armed projection read failing like a storage error. */
export const makeReadFault = () => {
  type Read = Parameters<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>;
  let armed: ((read: Readonly<Read>) => boolean) | undefined;
  let fired = 0;
  const wrap = (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ): ProjectionStore.ProjectionStoreV2Shape => ({
    ...store,
    getThreadRecords: (threadId, fields, filter) =>
      Effect.suspend(() => {
        if (armed === undefined || !armed([threadId, fields, filter]))
          return store.getThreadRecords(threadId, fields, filter);
        armed = undefined;
        fired++;
        return Effect.fail(new ProjectionStoreReadError({ threadId }));
      }),
  });
  return {
    get fired() {
      return fired;
    },
    arm: (matches: (read: Readonly<Read>) => boolean) => {
      armed = matches;
      fired = 0;
    },
    runtime: (name: string) =>
      ProviderReplayHarness.layerWithRegistry({ name }, adapters, {
        databaseLayer: database,
        runEffectWorker: false,
        serverSettingsLayer: settingsLayer,
        wrapProjectionStore: (store) => lifecycleOracle.wrapProjectionStore(wrap(store)),
      }),
  };
};

export const layerOver = (runtime: typeof harness) => {
  const storage = Layer.mergeAll(
    SubagentActivityHub.layer.pipe(Layer.provideMerge(runtime)),
    Layer.mergeAll(CommandReceiptStore.layer, ProjectionMaintenance.layer).pipe(
      Layer.provide(database),
    ),
    database,
  );
  return ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        storage,
        settingsLayer,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(Layer.merge(storage, settingsLayer)),
  );
};
export const layerTest = layerOver(harness);

export const seed = Effect.fn("WaveTest.seed")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch(
    commands.threadCreate({
      commandId: CommandId.make(`command:${name}:create`),
      threadId,
      projectId: ProjectId.make("project:durable-wave"),
      title: "Wave parent",
      modelSelection,
    }),
  );
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`command:${name}:message`),
      messageId: MessageId.make(`message:${name}:prompt`),
      threadId,
      text: "Start a wave",
    }),
  );
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs[0]!;
  assert.isNotNull(run.rootNodeId);
  return { threadId, runId: run.id, rootNodeId: run.rootNodeId! };
});

export const request = (
  parent: Effect.Success<ReturnType<typeof seed>>,
  key: string,
  wakePolicy: "all_settled" | "first_failure_or_all" | "each",
  count: number,
  maxParallel = count,
) => ({
  type: "wave.request" as const,
  commandId: CommandId.make(`command:${parent.threadId}:${key}`),
  parentThreadId: parent.threadId,
  clientRequestId: key,
  fingerprint: key,
  manifest: {
    parentRunId: parent.runId,
    parentNodeId: parent.rootNodeId,
    rosterName: "Review Council",
    wakePolicy,
    maxParallel,
    seats: Array.from({ length: count }, (_, index) => ({
      label: `Reviewer ${index + 1}`,
      brief: `Seat ${index + 1} brief`,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    })),
  },
});

export const launch = Effect.fn("WaveTest.launch")(function* (
  parentThreadId: ThreadId,
  waveId: string,
  seatIndex: number,
  finalAttempt = true,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "wave.member.launch",
    commandId: WaveCoordinator.waveSeatCommandId(waveId, seatIndex),
    parentThreadId,
    waveId,
    seatIndex,
    finalAttempt,
  });
});

export const finish = Effect.fn("WaveTest.finish")(function* (
  threadId: ThreadId,
  status: "completed" | "interrupted" | "failed" | "cancelled" | "rolled_back" = "completed",
  recorded?: Deferred.Deferred<void>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.runUpdated({
        id: `event:${run.id}:${status}`,
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status, completedAt: now },
      }),
    ],
  });
  if (recorded !== undefined) yield* Deferred.succeed(recorded, undefined);
  yield* orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id });
});

/** A wave page member's full (`detail: true`) task result, or undefined for a compact row, handle or no task. */
export const fullTask = (member: OrchestratorMcpWaveStatusResult["members"][number] | undefined) =>
  member?.task !== null && member?.task !== undefined && "childNodeId" in member.task
    ? member.task
    : undefined;

// The byte cap A7 fixes for a compact row's summary.
export const COMPACT_SUMMARY_BYTES = 600;

/** A wave page member's compact task row, or undefined for a full record, handle or no task. */
export const compactTask = (
  member: OrchestratorMcpWaveStatusResult["members"][number] | undefined,
) =>
  member?.task !== null &&
  member?.task !== undefined &&
  "childThreadId" in member.task &&
  !("childNodeId" in member.task)
    ? member.task
    : undefined;

/** Every member of the wave, read page by page in full, checking each whole tool result stays bounded. */
export const pageWave = Effect.fn("WaveTest.pageWave")(function* (
  mcp: OrchestratorMcpService.OrchestratorMcpService["Service"],
  scope: McpInvocationScope,
  waveId: string,
) {
  const members: Array<OrchestratorMcpWaveStatusResult["members"][number]> = [];
  let cursor: string | undefined;
  do {
    const page = yield* mcp.taskStatus(scope, {
      waveId,
      detail: true,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!("members" in page)) throw new Error("Expected a wave page");
    assert.isAtMost(callToolResultBytes(page), 30_000);
    assert.isAtLeast(page.members.length, 1);
    members.push(...page.members);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return members;
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "wave-page-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "wave-page-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const decodeStatus = Schema.decodeUnknownEffect(OrchestratorMcpTaskStatusResult);

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export const statusReader = Effect.fn("WaveTest.statusReader")(function* (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  parentId: ThreadId,
) {
  const server = yield* McpServer.McpServer.pipe(
    Effect.provide(
      McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
        Layer.provideMerge(layerInProcessMcpServer),
        Layer.provide(makeMcpLayer(orchestrator)),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: orchestrator.getThreadRecords,
            getThreadShell: orchestrator.getThreadShell,
            getWave: orchestrator.getWave,
          }),
        ),
      ),
    ),
  );
  return Effect.fn("WaveTest.readStatus")(function* (input: Record<string, unknown>) {
    const result = yield* server
      .callTool({
        name: "task_status",
        arguments: input,
      })
      .pipe(
        Effect.provideService(McpInvocationContext, mcpScope(parentId)),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    assert.isFalse(result.isError);
    assert.isAtMost(Buffer.byteLength(encodeUnknownJson(result), "utf8"), 30_000);
    const page = result.structuredContent;
    const [text] = result.content;
    assert.deepEqual(text?.type === "text" ? decodeUnknownJson(text.text) : undefined, page);
    return yield* decodeStatus(page);
  });
});

export const finishWithOutput = Effect.fn("WaveTest.finishWithOutput")(function* (
  threadId: ThreadId,
  text: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.messageUpdated({
        id: `event:${run.id}:output`,
        runId: run.id,
        occurredAt: now,
        payload: messageFixture({
          id: MessageId.make(`message:${run.id}:output`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
        }),
      }),
    ],
  });
  yield* finish(threadId);
});

export const capRun = Effect.fn("WaveTest.capRun")(function* (
  threadId: ThreadId,
  text: string,
  options?: {
    readonly deferPause?: boolean;
    readonly toolStatus?: "failed" | "cancelled";
    readonly evidence?: { readonly turnCount?: number; readonly turnLimit?: number };
    /** Ends the run with this provider failure instead of a resumable request cap. */
    readonly failure?: OrchestrationV2ProviderFailure;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { thread, runs, providerThreads, attempts } = yield* orchestrator.getThreadRecords(
    threadId,
    ["runs", "providerThreads", "attempts"],
  );
  const run = runs.at(-1)!;
  const providerThread = providerThreads.find((thread) => thread.id === run.providerThreadId)!;
  const attempt = attempts.find((attempt) => attempt.id === run.activeAttemptId)!;
  const startedAt = yield* DateTime.now;
  yield* TestClock.adjust("250 millis");
  const now = yield* DateTime.now;
  const event = {
    threadId,
    runId: run.id,
    occurredAt: now,
  };
  yield* sink.write({
    ...(options?.deferPause === true
      ? { commandId: CommandId.make(`command:runtime-reconcile:test:${run.id}`) }
      : {}),
    events: [
      {
        ...event,
        id: EventId.make(`event:${run.id}:native-session`),
        type: "provider-thread.updated",
        payload: {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "capped-native-session",
            strength: "strong",
          },
        },
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:capped-text`),
        type: "message.updated",
        payload: messageFixture({
          id: MessageId.make(`message:${run.id}:partial`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
        }),
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:cap`),
        type: "turn-item.updated",
        payload: turnItemFixture({
          id: TurnItemId.make(`item:${run.id}:cap`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          ordinal: 2,
          status: "failed",
          title: "Request limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: options?.failure ?? {
            class: "turn_limit_reached",
            code: "max_turn_requests",
            message: "Request limit reached",
            retryable: null,
            turnLimit: {
              canContinueInSession: true,
              ...(options?.evidence ?? { turnCount: 9, turnLimit: 9 }),
            },
          },
        }),
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:attempt`),
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "failed",
          startedAt,
          completedAt: now,
          startedModes: {
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          },
        },
      },
      ...(options?.toolStatus === undefined
        ? []
        : [
            {
              ...event,
              id: EventId.make(`event:${run.id}:incomplete-tool`),
              type: "turn-item.updated" as const,
              payload: {
                id: TurnItemId.make(`item:${run.id}:incomplete-tool`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 3,
                status: options.toolStatus,
                title: "Unfinished tool work",
                startedAt,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool" as const,
                toolName: "Review",
                input: {},
              },
            },
          ]),
      {
        ...event,
        id: EventId.make(`event:${run.id}:capped`),
        type: "run.updated",
        payload: { ...run, status: "failed", startedAt, completedAt: now },
      },
    ],
  });
  if (options?.deferPause !== true)
    yield* orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id });
  return run;
});

export const childId = (result: Orchestrator.OrchestratorV2DispatchResult) => {
  const event = result.storedEvents.find(
    ({ event }) => event.type === "wave.member.launched",
  )?.event;
  assert.equal(event?.type, "wave.member.launched");
  if (event?.type !== "wave.member.launched") throw new Error("Missing wave launch");
  return event.payload.childThreadId;
};

/** Delegates one task with the given automatic budget and returns its child thread. */
export const delegatedChild = Effect.fn("WaveTest.delegatedChild")(function* (
  parent: Effect.Success<ReturnType<typeof seed>>,
  name: string,
  maxAutoContinuations: number,
  completionWake: "settled_only" | "always" = "settled_only",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const task = `Review the change (${name})`;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`command:${parent.threadId}:${name}`),
    parentThreadId: parent.threadId,
    parentRunId: parent.runId,
    parentNodeId: parent.rootNodeId,
    task,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake,
    createdBy: "agent",
    creationSource: "mcp",
    maxAutoContinuations,
  });
  const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
  return subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
});

export const taskOfChild = (parentThreadId: ThreadId, childThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
    return subagents.find((task) => task.childThreadId === childThreadId)!;
  });

export const pauseNotices = (parentThreadId: ThreadId, taskId: NodeId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { messages } = yield* orchestrator.getThreadRecords(parentThreadId, ["messages"]);
    return messages.filter((message) =>
      message.id.startsWith(`message:delegated-task-pause:${encodeURIComponent(taskId)}:`),
    );
  });

export const runsOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs;
  });

/** Ends a thread's first run like its provider would, which lets the run-end reaction run. */
export const endFirstRun = Effect.fn("WaveTest.endFirstRun")(function* (threadId: ThreadId) {
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* runsOf(threadId))[0]!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.runUpdated({
        id: EventId.make(`event:${threadId}:ended`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      }),
    ],
  });
});

/** Resolves once the run-end reaction has started the given queued run. */
export const runStarted = (runId: RunId) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    // Read before forking, so an event written before the fiber first runs is replayed, not missed.
    const afterSequence = yield* sink.latestSequence();
    return yield* sink.stream({ afterSequence }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status !== "queued",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  });

/**
 * The automatic attempt reads the parent's task row twice before the failure record re-reads it,
 * so the third such read is the one that must fail.
 */
export const recordReadMatcher = (parentThreadId: ThreadId, taskId: NodeId) => {
  let reads = 0;
  return ([threadId, fields, filter]: Readonly<
    Parameters<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>
  >) => {
    if (
      threadId !== parentThreadId ||
      fields.length !== 1 ||
      fields[0] !== "subagents" ||
      filter?.subagentIds?.[0] !== taskId
    )
      return false;
    return ++reads === 3;
  };
};

export const deliver = Effect.fn("WaveTest.deliver")(function* (
  run: OrchestrationV2Run,
  accept = true,
) {
  const { generation, messageId, taskIds } = run.delegatedCompletion!.delivery!;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`command:wake:${messageId}`),
      threadId: run.threadId,
      messageId,
      text: "Completion notification",
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: { parentRunId: run.id, generation, taskIds },
    }),
  );
  if (accept) {
    yield* orchestrator.dispatch({
      type: "notification.delivery.accept",
      commandId: CommandId.make(`command:accept:${messageId}`),
      threadId: run.threadId,
      messageId,
    });
  }
  return messageId;
});

export const mcpScope = (parentThreadId: ThreadId) =>
  ({
    environmentId: EnvironmentId.make("wave-cap"),
    requestNamespace: "wave-cap",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "session:turn-cap",
      providerInstanceId: instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 1,
  }) satisfies McpInvocationScope;

export const makeMcpLayer = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  target: ProviderAdapter.ProviderAdapterV2["Service"] = adapter,
  getThreadRecords: Orchestrator.OrchestratorV2["Service"]["getThreadRecords"] = orchestrator.getThreadRecords,
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords,
          getUsageLimitObservations: () => Effect.succeed([]),
          getWave: orchestrator.getWave,
          recoverDelegatedTask: orchestrator.recoverDelegatedTask,
          delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
          isTaskTimeoutClaimed: orchestrator.isTaskTimeoutClaimed,
          dispatch: orchestrator.dispatch,
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          hasReceipt: () => Effect.succeed(false),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: target.instanceId,
              driver: target.driver,
              enabled: true,
              installed: true,
              version: "test",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                { slug: modelSelection.model, name: "GPT", isCustom: false, capabilities: null },
              ],
              supportedRuntimeModes: ["full-access"],
              slashCommands: [],
              skills: [],
            },
          ]),
        }),
        ProviderAdapterRegistryTestkit.layerFromAdapters([target]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        settingsLayer,
      ),
    ),
  );
