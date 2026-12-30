import { layerTestSubagentActivity, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as NodeURL from "node:url";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  type ModelSelection,
  NodeId,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpTaskBatchStatusResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadReadPage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer } from "effect/ai";

import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "../orchestration-v2/ThreadManagementService.testkit.ts";
import { turnItemFixture } from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@hobotnica/provider-testing/replayTranscript";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { layerInProcessMcpServer } from "./McpHttpServer.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  layerOrchestratorMcpDependencies,
  makeContextTransfer,
  makeThreadProjection,
  type SubagentInput,
} from "./OrchestratorMcpService.testkit.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(layerTestSubagentActivity),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";
const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadPage);
const longFollowupResult = "Long delegated follow-up line. ".repeat(1_500);

const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeBatch = Schema.decodeUnknownEffect(OrchestratorMcpTaskBatchStatusResult);
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);
// The byte cap A7 fixes for a compact row's summary.
const COMPACT_SUMMARY_BYTES = 600;

const failureParentThreadId = ThreadId.make("thread:mcp-failure-parent");
const failureChildThreadId = ThreadId.make("thread:mcp-failure-child");
const failureOriginalTaskId = NodeId.make("node:mcp-failure-original");
const failureFollowupTaskId = NodeId.make("node:mcp-failure-followup");
const failureSpawnRunId = RunId.make("run:mcp-failure-spawn");
const failureLaterRunId = RunId.make("run:mcp-failure-later");
const failureFollowupRunId = RunId.make("run:mcp-failure-followup");
const failureAt = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
const usageLimitFacts = { class: "usage_limit", code: "1308", retryable: false } as const;

const usageLimitFailure = (resetAt: string): OrchestrationV2ProviderFailure => ({
  class: "usage_limit",
  code: "1308",
  message: "Plan limit reached.",
  retryable: false,
  resetAt,
});

const connectionLostFailure: OrchestrationV2ProviderFailure = {
  class: "transport_error",
  code: "connection_lost",
  message: "Connection lost. Send a message to continue.",
  retryable: true,
};

const failureParentTask = (
  id: NodeId,
  status: "failed" | "completed" | "running",
): SubagentInput => ({
  id,
  threadId: failureParentThreadId,
  origin: "app_owned",
  childThreadId: failureChildThreadId,
  driver: ProviderDriverKind.make("codex"),
  model: codexModel,
  status,
  result: status === "running" ? null : "The agent stopped.",
  completedAt: status === "running" ? null : failureAt,
  completionDelivery: { state: status === "running" ? "pending" : "acknowledged" },
});

/** The child of `failureOriginalTaskId`: each run's root error, and the results it sent back. */
const failureChildProjection = (input: {
  readonly runs: ReadonlyArray<{
    readonly id: RunId;
    readonly ordinal: number;
    readonly status: "failed" | "completed" | "running";
    readonly delegatedTaskId?: NodeId;
    readonly failure?: OrchestrationV2ProviderFailure;
  }>;
  readonly transfers: ReadonlyArray<{ readonly id: string; readonly runId?: RunId }>;
}): OrchestrationV2ThreadProjection =>
  makeThreadProjection({
    thread: {
      id: failureChildThreadId,
      title: "Child",
      forkedFrom: { type: "node", nodeId: failureOriginalTaskId },
    },
    runs: input.runs.map((run) => ({
      id: run.id,
      ordinal: run.ordinal,
      status: run.status,
      rootNodeId: NodeId.make(`node:${run.id}`),
      startedAt: failureAt,
      completedAt: run.status === "running" ? null : failureAt,
      ...(run.delegatedTaskId === undefined ? {} : { delegatedTaskId: run.delegatedTaskId }),
    })),
    turnItems: input.runs.flatMap((run) =>
      run.failure === undefined
        ? []
        : [
            turnItemFixture({
              id: TurnItemId.make(`item:${run.id}:error`),
              threadId: failureChildThreadId,
              runId: run.id,
              nodeId: NodeId.make(`node:${run.id}`),
              ordinal: 1,
              status: "failed",
              startedAt: failureAt,
              completedAt: failureAt,
              updatedAt: failureAt,
              type: "error",
              failure: run.failure,
            }),
          ],
    ),
    contextTransfers: input.transfers.map((transfer) =>
      makeContextTransfer({
        id: ContextTransferId.make(transfer.id),
        type: "subagent_result",
        sourceThreadId: failureChildThreadId,
        targetThreadId: failureParentThreadId,
        ...(transfer.runId === undefined ? {} : { sourcePoint: { runId: transfer.runId } }),
      }),
    ),
  });

/** Reads each task through `task_status` against a mocked parent and child projection. */
const readTasksWithChild = (
  tasks: ReadonlyArray<SubagentInput>,
  child: OrchestrationV2ThreadProjection,
): Effect.Effect<ReadonlyArray<OrchestratorMcpDelegateTaskResult>> => {
  const parent = makeThreadProjection({
    thread: { id: failureParentThreadId },
    subagents: tasks,
  });
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-failure"),
    requestNamespace: "mcp-failure-parent",
    thread: {
      threadId: failureParentThreadId,
      providerSessionId: "mcp-failure-parent",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* Effect.forEach(tasks, (task) =>
      server.callTool({ name: "task_status", arguments: { taskId: task.id } }).pipe(
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flatMap((result) => decodeDelegateTaskResult(result.structuredContent)),
        Effect.orDie,
      ),
    );
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provide(
      layerOrchestratorToolkit.pipe(
        Layer.provideMerge(layerInProcessMcpServer),
        Layer.provide(
          layerOrchestratorMcpDependencies({
            getThreadRecords: (threadId, _fields, filter) => {
              const turnItemRunIds = filter?.turnItemRunIds;
              return Effect.succeed(
                threadId === failureParentThreadId
                  ? parent
                  : {
                      ...child,
                      // The store returns only the turn items of the runs a read names.
                      turnItems:
                        turnItemRunIds === undefined
                          ? child.turnItems
                          : child.turnItems.filter(
                              (item) => item.runId !== null && turnItemRunIds.includes(item.runId),
                            ),
                    },
              );
            },
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          }),
        ),
      ),
    ),
  );
};

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../orchestration-v2/testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(function* (
  followupResult: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(NodeURL.fileURLToPath(delegatedTaskStatusTranscriptFile));
  // The recording names the parent, then the child, after the fixture's titles; this test's differ.
  const threadNames = ["MCP replay parent", delegatedPrompt];
  const transcript = yield* decodeProviderReplayNdjson(
    text
      .replaceAll(queuedFollowupResult, followupResult)
      .replace(
        /"name":"Replay fixture: delegated_task_status"/g,
        () => `"name":${JSON.stringify(threadNames.shift())}`,
      ),
  );
  // The recording ends when the recorder closes the app-server while the parent
  // turn is still open. This test keeps acting as that parent afterwards, and
  // replaying the exit would kill the shared process and fail the parent run.
  return {
    ...transcript,
    entries: transcript.entries.filter((entry) => entry.type !== "runtime_exit"),
  };
}, Effect.provide(layerNodePlatform));

function makeProviderSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities:
          input.optionDescriptors === undefined
            ? null
            : { optionDescriptors: input.optionDescriptors },
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerMemorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const stored = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = stored.get(name);
        if (existing) return existing;
        const value = new Uint8Array(bytes).fill(7);
        stored.set(name, value);
        return value;
      }),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
});

describe("orchestrator MCP toolkit", () => {
  it.live.each([
    { label: "distinct", result: queuedFollowupResult, latestSummary: queuedFollowupResult },
    { label: "identical", result: delegatedResult, latestSummary: null },
    { label: "emoji", result: "😀", latestSummary: "😀" },
    { label: "long", result: longFollowupResult, latestSummary: longFollowupResult },
  ])("reports $label child results", ({ result, latestSummary }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("delegated-task-status");
      const rawTranscript = yield* readDelegatedTaskStatusTranscript(result);
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(rawTranscript, cwd),
      );
      // One registry layer, so the orchestrator and the toolkit share one replay.
      const layerRegistry =
        CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript);
      const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
        {
          name: "delegated-task-status/codex",
          transcript,
          commands: [],
          runtimePolicyOverride: { cwd },
        },
        {
          ...CodexOrchestratorReplayHarness,
          makeProviderAdapterRegistryLayer: () => layerRegistry,
        },
      );
      // SQL spans carry no bound parameters, so this records which thread each tool read.
      const threadRecordReads: Array<{
        readonly threadId: ThreadId;
        readonly fields: ReadonlyArray<string>;
      }> = [];
      const layerOrchestration = Layer.merge(
        layerOrchestrator,
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const service = yield* ThreadManagementService.ThreadManagementService;
            return ThreadManagementService.ThreadManagementService.of({
              ...service,
              getThreadRecords: (threadId, fields, filter) =>
                Effect.sync(() => threadRecordReads.push({ threadId, fields })).pipe(
                  Effect.andThen(service.getThreadRecords(threadId, fields, filter)),
                ),
            });
          }),
        ).pipe(
          Layer.provide(
            ThreadManagementServiceTestkit.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                CommandReceiptStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory)),
              ),
            ),
          ),
        ),
      );
      const layerProviderRegistry = ProviderRegistryMock.layer([
        makeProviderSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: codexModel,
        }),
      ]);
      const layerTest = layerOrchestratorToolkit.pipe(
        Layer.provideMerge(layerInProcessMcpServer),
        Layer.provideMerge(layerOrchestration),
        Layer.provide(layerRegistry.pipe(Layer.provide(McpProviderSessions.layer))),
        Layer.provide(layerProviderRegistry),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            workspaceScanDirectory: Effect.succeed,
            getById: () => Effect.succeedNone,
            snapshot: Effect.succeed({ projects: [], updatedAt: "2026-06-17T00:00:00.000Z" }),
          }),
        ),
        Layer.provideMerge(
          SecretRequests.layer.pipe(
            Layer.provide(layerMemorySecretStore),
            Layer.provide(layerOrchestration),
          ),
        ),
        Layer.provide(layerNodePlatform),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const parentCreate = yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:create"),
          threadId: parentThreadId,
          projectId,
          title: "MCP replay parent",
          modelSelection: codexSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:start"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:mcp-replay-parent:start"),
          text: parentPrompt,
          attachments: [],
          modelSelection: codexSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: parentCreate.sequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Parent provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replay"),
          requestNamespace: "mcp-provider-session-replay-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "mcp-provider-session-replay-parent",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const delegationStartSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const delegatedCall = yield* invoke("delegate_task", {
          task: delegatedPrompt,
          target: {
            providerInstanceId: codexInstanceId,
            model: codexModel,
          },
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
          contextMode: "fork_latest_stable",
        });
        const delegatedStart = yield* decodeDelegateTaskResult(
          delegatedCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegatedStart.childRunId).not.toBeNull();
        expect(delegatedStart.warnings?.[0]).toContain("task brief only");
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: delegationStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "context-transfer.created" &&
                stored.event.payload.type === "subagent_result" &&
                stored.event.payload.sourceThreadId === delegatedStart.childThreadId &&
                stored.event.payload.sourcePoint.runId === delegatedStart.childRunId,
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Delegated result transfer was not created."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const delegatedStatusCall = yield* invoke("task_status", {
          taskId: delegatedStart.taskId,
        });
        const delegated = yield* decodeDelegateTaskResult(
          delegatedStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegated).toMatchObject({
          status: "completed",
          summary: delegatedResult,
          providerInstanceId: codexInstanceId,
          hasPendingChildRuns: false,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });
        expect(delegated.resultContextTransferId).not.toBeNull();

        const delegatedChild = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
        expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
        const followupStartSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const runningFollowupCall = yield* invoke("hobotnica_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: cancellationPrompt,
          clientRequestId: "delegated-child-replay-running-1",
        });
        const runningFollowup = yield* decodeThreadSendResult(
          runningFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: followupStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const queuedFollowupCall = yield* invoke("hobotnica_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: queuedFollowupPrompt,
          mode: "queue",
          clientRequestId: "delegated-child-replay-queued-1",
        });
        const queuedFollowup = yield* decodeThreadSendResult(
          queuedFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(queuedFollowup).toMatchObject({
          status: "queued",
          delivery: "queued",
        });

        const pendingProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        const followupTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter(
          (task) => task.childThreadId === delegated.childThreadId && task.id !== delegated.taskId,
        );
        expect(followupTasks).toHaveLength(2);
        expect(followupTasks.every((task) => task.result === null)).toBe(true);
        expect(followupTasks.map((task) => task.id)).toEqual([
          runningFollowup.taskId,
          queuedFollowup.taskId,
        ]);
        expect(pendingProjection.runs.find((run) => run.id === delegated.childRunId)?.status).toBe(
          "completed",
        );
        expect(pendingProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "running",
        );
        expect(pendingProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "queued",
        );
        expect(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
            (run) => run.status === "running",
          ),
        ).toBe(true);

        const pendingStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const pendingStatus = yield* decodeDelegateTaskResult(
          pendingStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(pendingStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: true,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });

        const finalSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const interruptCall = yield* invoke("hobotnica_thread_interrupt", {
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
          clientRequestId: "interrupt-delegated-child-replay-1",
        });
        expect(interruptCall.isError).toBe(true);
        expect(interruptCall.content).toContainEqual(
          expect.objectContaining({
            text: expect.stringContaining("Cancel a delegated child with task_cancel"),
          }),
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:interrupt-delegated-child-replay"),
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedFollowup.runId &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Queued follow-up did not complete."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const finalProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(finalProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "interrupted",
        );
        expect(finalProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "completed",
        );
        expect(
          finalProjection.turnItems.find(
            (item) => item.runId === runningFollowup.runId && item.type === "run_interrupt_result",
          ),
        ).toMatchObject({
          message: "Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === followupTasks[1]!.id &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up task did not settle."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
        ).toBe("interrupted");
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
        ).toMatchObject({
          status: "completed",
          result,
        });
        expect(
          finishedParent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === delegated.childThreadId,
          ),
        ).toHaveLength(3);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const followupId = followupTasks[1]!.id;
        for (const taskIds of [[followupId], [delegated.taskId, followupId]]) {
          const batch = yield* invoke("task_status", { taskIds });
          expect(batch.isError).not.toBe(true);
          expect(batch.structuredContent).toMatchObject({
            tasks: taskIds.map((taskId) => ({ taskId, status: "completed" })),
          });
          // Rows are compact by default; the text carries the same rows as structuredContent.
          const rows = (batch.structuredContent as { tasks: Array<Record<string, unknown>> }).tasks;
          for (const row of rows) {
            expect(row).not.toHaveProperty("childRunId");
            expect(row).not.toHaveProperty("telemetry");
            expect(row.link).toBeDefined();
          }
          const [text] = batch.content;
          expect(text?.type === "text" ? JSON.parse(text.text) : undefined).toEqual(
            batch.structuredContent,
          );
          const followupRow = rows.find((row) => row.taskId === followupId);
          if (Buffer.byteLength(result, "utf8") > COMPACT_SUMMARY_BYTES) {
            expect(followupRow?.summaryTruncated).toBe(true);
            expect(Buffer.byteLength(String(followupRow?.summary), "utf8")).toBeLessThanOrEqual(
              COMPACT_SUMMARY_BYTES,
            );
          } else {
            expect(followupRow).not.toHaveProperty("summaryTruncated");
            expect(followupRow?.summary).toBe(result);
          }
          const rowsInOrder: Array<OrchestratorMcpTaskBatchStatusResult["tasks"][number]> = [];
          let cursor: string | undefined;
          do {
            const detailed = yield* invoke("task_status", {
              taskIds,
              detail: true,
              ...(cursor ? { cursor } : {}),
            });
            expect(detailed.isError).not.toBe(true);
            expect(Buffer.byteLength(JSON.stringify(detailed))).toBeLessThanOrEqual(30_000);
            const page = yield* decodeBatch(detailed.structuredContent).pipe(Effect.orDie);
            expect(page.tasks.length).toBeGreaterThan(0);
            rowsInOrder.push(...page.tasks);
            expect(rowsInOrder.length).toBeLessThanOrEqual(taskIds.length);
            cursor = page.nextCursor;
          } while (cursor !== undefined);
          expect(rowsInOrder.map((task) => task.taskId)).toEqual(taskIds);
          expect(rowsInOrder.every((task) => "childRunId" in task)).toBe(true);
          const followup = rowsInOrder[taskIds.indexOf(followupId)]!;
          if (result === longFollowupResult) {
            expect(followup.summaryTruncated).toBe(true);
            expect(followup.summary).toBe(result.slice(0, 1_497) + "...");
          } else {
            expect(followup.summary).toBe(result);
          }
        }
        const afterBatch = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [followupId],
        });
        expect(afterBatch.subagents[0]?.completionDelivery?.state).toBe("claimed");
        const finalStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const finalStatus = yield* decodeDelegateTaskResult(finalStatusCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(finalStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: false,
          latestTerminalRunId: queuedFollowup.runId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: latestSummary,
        });
        const followupTransfer = finishedParent.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourcePoint.runId === queuedFollowup.runId,
        );
        expect(followupTransfer).toBeDefined();
        expect(finalStatus.latestTerminalResultContextTransferId).toBe(followupTransfer?.id);
        expect(finalStatus.latestTerminalResultContextTransferId).not.toBe(
          delegated.resultContextTransferId,
        );
        const transferReads: Array<string> = [];
        const messageReads: Array<string> = [];
        const runReads: Array<string> = [];
        const projectionTableReads: Array<string> = [];
        const acknowledgementReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query !== "string") return;
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                if (
                  parent.name === "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution"
                ) {
                  acknowledgementReads.push(query);
                  break;
                }
                parent = Option.getOrUndefined(parent.parent);
              }
              for (const [, table] of query.matchAll(/FROM orchestration_v2_projection_(\w+)/gi)) {
                projectionTableReads.push(table!);
              }
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)) {
                transferReads.push(query);
              }
              if (/SELECT\s+payload_json\s+FROM orchestration_v2_projection_runs/i.test(query)) {
                runReads.push(query);
              }
              if (
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const wait = yield* invoke(
          "hobotnica_thread_wait",
          { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(wait.isError).not.toBe(true);
        const expectedWait = {
          threadId: delegated.childThreadId,
          runId: queuedFollowup.runId,
          status: "completed",
          timedOut: false,
        };
        expect(wait.structuredContent).toEqual(expectedWait);
        expect(messageReads).toEqual([]);
        expect(transferReads).toHaveLength(0);
        const settledWait = yield* invoke(
          "hobotnica_thread_wait",
          {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            untilDelegatedWorkSettled: true,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(settledWait.isError).not.toBe(true);
        expect(settledWait.structuredContent).toMatchObject({
          ...expectedWait,
          resultRun: { runId: queuedFollowup.runId, status: "completed" },
        });
        expect(messageReads.length).toBeGreaterThan(0);
        expect(
          messageReads.filter((query) => query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        // The orchestrator's restart-continuation guard still reads its own records.
        expect(
          messageReads.filter((query) => !query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        const parentlessRead = yield* invoke(
          "hobotnica_thread_read",
          {
            threadId: delegated.childThreadId,
            limit: 100,
            maxCharsPerItem: result === "😀" ? 1 : 50_000,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(parentlessRead.isError).not.toBe(true);
        expect(transferReads).toHaveLength(0);
        const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterParentlessRead.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        const read = yield* invoke("hobotnica_thread_read", {
          threadId: delegated.childThreadId,
          limit: 100,
          maxCharsPerItem: result === "😀" ? 1 : 500,
        }).pipe(Effect.withTracer(tracer));
        expect(read.isError).not.toBe(true);
        expect(transferReads.length).toBeGreaterThan(0);
        const firstPage = yield* decodeThreadRead(read.structuredContent);
        const finalItem = firstPage.items.find((item) => item.text === result.slice(0, 500));
        expect(finalItem).toBeDefined();
        if (result.length > 500) {
          yield* invoke("hobotnica_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: result.length,
          });
        } else {
          const parentlessPage = yield* decodeThreadRead(parentlessRead.structuredContent);
          expect(firstPage.items.map((item) => [item.itemId, item.text])).toEqual(
            parentlessPage.items.map((item) => [item.itemId, item.text]),
          );
        }
        let text = finalItem!.text ?? "";
        let nextTextOffset = finalItem?.nextTextOffset ?? null;
        while (nextTextOffset !== null) {
          const beforeContinuation = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            beforeContinuation.subagents.find((task) => task.id === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const continuation = yield* invoke("hobotnica_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: nextTextOffset,
            maxCharsPerItem: 50_000,
          }).pipe(Effect.withTracer(tracer));
          const nextPage = yield* decodeThreadRead(continuation.structuredContent);
          text += nextPage.items[0]?.text ?? "";
          nextTextOffset = nextPage.items[0]?.nextTextOffset ?? null;
        }
        expect(text).toBe(result);
        // The acknowledgement reads the task and its spawning run by id, not the parent's history.
        expect(acknowledgementReads.length).toBeGreaterThan(0);
        expect(
          acknowledgementReads.filter(
            (query) =>
              /FROM orchestration_v2_projection_(nodes|run_attempts)\b/.test(query) ||
              (/FROM orchestration_v2_projection_runs\b/.test(query) &&
                !query.includes("AND run_id IN")) ||
              (/FROM orchestration_v2_projection_subagents\b/.test(query) &&
                !query.includes("AND subagent_id IN")),
          ),
        ).toEqual([]);
        const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterRead.subagents.find((task) => task.id === queuedFollowup.taskId)?.completionDelivery
            ?.state,
        ).toBe("acknowledged");

        const messageReadsBeforeCapabilities = messageReads.length;
        const tableReadsBeforeCapabilities = projectionTableReads.length;
        const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
          Effect.withTracer(tracer),
        );
        expect(capabilities.isError).not.toBe(true);
        expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        // The caller check reads only the thread row, never its history; the usage-limit
        // observation read scans the failed-error index alone.
        expect(new Set(projectionTableReads.slice(tableReadsBeforeCapabilities))).toEqual(
          new Set(["threads", "turn_items"]),
        );
        const runReadsBeforeStatus = runReads.length;
        const transferReadsBeforeStatus = transferReads.length;
        const threadRecordReadsBeforeStatus = threadRecordReads.length;
        const statusAgain = yield* invoke("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
        );
        expect(statusAgain.isError).not.toBe(true);
        // A task wait reads result transfers and runs from the child; the parent's stay unread.
        expect(runReads).toHaveLength(runReadsBeforeStatus + 1);
        expect(transferReads).toHaveLength(transferReadsBeforeStatus + 1);
        expect(
          threadRecordReads
            .slice(threadRecordReadsBeforeStatus)
            .filter(({ fields }) => fields.includes("runs") || fields.includes("contextTransfers"))
            .map(({ threadId }) => threadId),
        ).toEqual([delegated.childThreadId]);
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect("reports a failed task's failure from the run its result transfer names", () =>
    Effect.gen(function* () {
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      const [result] = yield* readTasksWithChild(
        [failureParentTask(failureOriginalTaskId, "failed")],
        failureChildProjection({
          runs: [
            {
              id: failureSpawnRunId,
              ordinal: 1,
              status: "failed",
              failure: usageLimitFailure(resetAt),
            },
            // A later turn of the child's own ends with another class.
            {
              id: failureLaterRunId,
              ordinal: 2,
              status: "failed",
              failure: connectionLostFailure,
            },
          ],
          transfers: [{ id: "transfer:mcp-failure-original", runId: failureSpawnRunId }],
        }),
      );
      expect(result).toMatchObject({
        taskId: failureOriginalTaskId,
        status: "failed",
        failure: usageLimitFacts,
        usageLimit: { limitedUntil: resetAt },
      });
    }),
  );

  it.effect(
    "carries no failure when the result transfer names a run the child no longer holds",
    () =>
      Effect.gen(function* () {
        const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        const [result] = yield* readTasksWithChild(
          [failureParentTask(failureOriginalTaskId, "failed")],
          failureChildProjection({
            runs: [
              {
                id: failureSpawnRunId,
                ordinal: 1,
                status: "failed",
                failure: usageLimitFailure(resetAt),
              },
            ],
            transfers: [{ id: "transfer:mcp-failure-original", runId: RunId.make("run:gone") }],
          }),
        );
        expect(result).toMatchObject({ taskId: failureOriginalTaskId, status: "failed" });
        expect(result).not.toHaveProperty("failure");
        expect(result).not.toHaveProperty("usageLimit");
      }),
  );

  it.effect.each([
    { label: "is the child's latest run", laterRun: false },
    { label: "precedes a later child run", laterRun: true },
  ])(
    "carries no failure for a legacy result transfer without a run id when the spawn run $label",
    ({ laterRun }) =>
      Effect.gen(function* () {
        const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        const [result] = yield* readTasksWithChild(
          [failureParentTask(failureOriginalTaskId, "failed")],
          failureChildProjection({
            runs: [
              {
                id: failureSpawnRunId,
                ordinal: 1,
                status: "failed",
                failure: usageLimitFailure(resetAt),
              },
              ...(laterRun
                ? [{ id: failureLaterRunId, ordinal: 2, status: "completed" as const }]
                : []),
            ],
            transfers: [{ id: "transfer:mcp-failure-original" }],
          }),
        );
        expect(result).toMatchObject({ taskId: failureOriginalTaskId, status: "failed" });
        expect(result).not.toHaveProperty("failure");
        expect(result).not.toHaveProperty("usageLimit");
      }),
  );

  it.effect(
    "carries no failure for an original whose spawn run is gone when only a follow-up's run failed",
    () =>
      Effect.gen(function* () {
        const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        const [result] = yield* readTasksWithChild(
          [
            failureParentTask(failureOriginalTaskId, "failed"),
            failureParentTask(failureFollowupTaskId, "failed"),
          ],
          failureChildProjection({
            runs: [
              {
                id: failureFollowupRunId,
                ordinal: 2,
                status: "failed",
                delegatedTaskId: failureFollowupTaskId,
                failure: usageLimitFailure(resetAt),
              },
            ],
            transfers: [{ id: "transfer:mcp-failure-original" }],
          }),
        );
        expect(result).toMatchObject({ taskId: failureOriginalTaskId, status: "failed" });
        expect(result).not.toHaveProperty("failure");
        expect(result).not.toHaveProperty("usageLimit");
      }),
  );

  it.effect.each(["completed", "running"] as const)("carries no failure on a %s task", (status) =>
    Effect.gen(function* () {
      const [result] = yield* readTasksWithChild(
        [failureParentTask(failureOriginalTaskId, status)],
        failureChildProjection({
          runs: [{ id: failureSpawnRunId, ordinal: 1, status }],
          transfers:
            status === "completed"
              ? [{ id: "transfer:mcp-failure-original", runId: failureSpawnRunId }]
              : [],
        }),
      );
      expect(result).toMatchObject({ taskId: failureOriginalTaskId, status });
      expect(result).not.toHaveProperty("failure");
      expect(result).not.toHaveProperty("usageLimit");
    }),
  );

  it.effect(
    "carries no usage limit on a running task whose untagged restart failed on the limit",
    () =>
      Effect.gen(function* () {
        const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        const restartRunId = RunId.make("run:mcp-failure-restart");
        const [result] = yield* readTasksWithChild(
          [failureParentTask(failureOriginalTaskId, "running")],
          failureChildProjection({
            runs: [
              { id: failureSpawnRunId, ordinal: 1, status: "running" },
              // An untagged restart of the original run; the task has not settled.
              {
                id: restartRunId,
                ordinal: 2,
                status: "failed",
                failure: usageLimitFailure(resetAt),
              },
            ],
            transfers: [{ id: "transfer:mcp-failure-restart", runId: restartRunId }],
          }),
        );
        expect(result).toMatchObject({ taskId: failureOriginalTaskId });
        expect(result).not.toHaveProperty("failure");
        expect(result).not.toHaveProperty("usageLimit");
      }),
  );
});
