import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestratorMcpThreadReadResult,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type VerifyGateResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  SECRET_REQUEST_UNSAVED_NOTE,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "vite-plus/test";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { EventSinkStreamError } from "../orchestration-v2/EventSink.ts";
import { LiveStreamBufferError } from "../orchestration-v2/LiveStreamBudget.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import {
  layerTestSubagentActivity,
  idleThreadProjection,
  liveThreadShell,
} from "./McpToolAccess.testkit.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(layerTestSubagentActivity),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const environmentId = EnvironmentId.make("environment-mcp-orchestrator-detail");
const projectId = ProjectId.make("project-mcp-orchestrator-detail");
const parentThreadId = ThreadId.make("thread-mcp-orchestrator-parent");
const childThreadId = ThreadId.make("thread-mcp-orchestrator-child");
const activeRunId = RunId.make("run-mcp-active");
const cancelledRunId = RunId.make("run-mcp-cancelled");
const childRunId = RunId.make("run-mcp-child");
const taskId = NodeId.make("node-mcp-task-1");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
const codexDriver = ProviderDriverKind.make("codex");

const customCodexInstanceId = ProviderInstanceId.make("codex-custom-workspace");
const parentInstanceId = ProviderInstanceId.make("codex");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-detail",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-detail",
    providerInstanceId: parentInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

function baseThread(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}) {
  return {
    id: input.threadId,
    projectId,
    title: input.title,
    createdBy: "user" as const,
    creationSource: "mcp" as const,
    modelSelection: {
      instanceId: input.instanceId,
      model: input.model,
    },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    archivedAt: null,
    deletedAt: null,
    providerInstanceId: input.instanceId,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(input: {
  readonly id: RunId;
  readonly ordinal: number;
  readonly status: "running" | "waiting" | "cancelled" | "queued" | "completed" | "failed";
  readonly instanceId?: ProviderInstanceId;
}) {
  return {
    id: input.id,
    ordinal: input.ordinal,
    status: input.status,
    modelSelection: {
      instanceId: input.instanceId ?? parentInstanceId,
      model: "gpt-5.4",
    },
    providerInstanceId: input.instanceId ?? parentInstanceId,
    requestedAt: now,
    startedAt: input.status === "cancelled" || input.status === "queued" ? null : now,
    completedAt: input.status === "cancelled" || input.status === "completed" ? now : null,
  };
}

it("readThread preserves caller access errors and prefers activity-run status over a newer cancelled queued run", async () => {
  let callerUnavailable = false;
  let pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"] = [
    {
      taskId: "task-subagent",
      kind: "subagent",
      parentTaskId: "task-parent",
      providerInstanceId: parentInstanceId,
      childThreadId,
    },
  ];
  const pullRequestLink = (number: number, state: "open" | "merged", watched: boolean) => ({
    host: "github.com",
    repository: "acme/web",
    number,
    url: `https://github.com/acme/web/pull/${number}`,
    source: "agent",
    linkedAt: `2026-08-04T11:0${number}:00.000Z`,
    snapshot: { state },
    stack: null,
    ...(watched
      ? {
          watch: {
            startedAt: "2026-08-04T11:30:00.000Z",
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: "2026-08-04T11:30:00.000Z",
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        }
      : {}),
  });
  const projection = {
    thread: {
      ...baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      }),
      pullRequests: [
        pullRequestLink(1, "merged", false),
        pullRequestLink(2, "open", true),
        ...[3, 4, 5, 6, 7, 8].map((number) => pullRequestLink(number, "open", false)),
      ],
    },
    runs: [
      makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
      makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
    ],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getTimelinePage: () =>
            Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
          getThreadRecords: (threadId) =>
            callerUnavailable
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId,
                    cause: "Caller unavailable",
                  }),
                )
              : threadId === parentThreadId
                ? Effect.succeed(projection)
                : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) =>
            callerUnavailable
              ? Effect.die("A failed caller read must not reach the target")
              : Effect.succeed(
                  threadId === parentThreadId
                    ? ({
                        ...projection.thread,
                        pinnedAt: now,
                        blockedOnThreadWait: true,
                        pendingBackgroundTasks,
                      } as unknown as OrchestrationV2ThreadShell)
                    : null,
                ),
          getProjectThreadRecords: (input) =>
            input.threadId === parentThreadId
              ? Effect.succeed(projection)
              : Effect.die(`unexpected thread ${input.threadId}`),
          getRunCount: () => Effect.succeed(projection.runs.length),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const result = yield* service.readThread(makeScope(), { threadId: parentThreadId });
    expect(result.thread?.status).toBe("running");
    expect(result.thread?.latestRunId).toBe(cancelledRunId);
    expect(result.thread?.activeRunId).toBe(activeRunId);
    expect(result.thread?.pinned).toBe(true);
    expect(result.thread?.blockedOnThreadWait).toBe(true);
    expect(result.thread?.pendingBackgroundTasks).toEqual([
      { taskId: "task-subagent", kind: "subagent", childThreadId },
    ]);
    // Every page read must not repeat each linked PR, and an open PR shows whether it is watched.
    // A thread with many open PRs previews a few, watched first, then newest.
    const listed = result.thread?.pullRequests ?? [];
    expect(listed.map((link) => link.number)).toEqual([2, 8, 7, 6, 5]);
    expect(result.thread?.openPullRequestCount).toBe(7);
    expect(listed.find((link) => link.number === 2)).toMatchObject({
      watching: true,
      watchStartedAt: "2026-08-04T11:30:00.000Z",
    });
    const laterPage = yield* service.readThread(makeScope(), {
      threadId: parentThreadId,
      afterPosition: 0,
    });
    expect(laterPage.thread?.pullRequests).toBeUndefined();
    expect(laterPage.thread?.pullRequestCount).toBe(8);
    // A read from past the tail is the newest page, which a linked environment asks for.
    const newestPage = yield* service.readThread(makeScope(), {
      threadId: parentThreadId,
      beforePosition: Number.MAX_SAFE_INTEGER,
    });
    expect(newestPage.thread?.pullRequests?.map((link) => link.number)).toEqual([2, 8, 7, 6, 5]);

    Object.assign(projection, {
      runs: [makeRun({ id: activeRunId, ordinal: 1, status: "completed" })],
    });
    const awaiting = yield* service.readThread(makeScope(), { threadId: parentThreadId });
    expect(awaiting.thread?.status).toBe("waiting");

    Object.assign(projection, {
      runs: [makeRun({ id: activeRunId, ordinal: 1, status: "failed" })],
    });
    const failed = yield* service.readThread(makeScope(), { threadId: parentThreadId });
    expect(failed.thread?.status).toBe("failed");

    Object.assign(projection, {
      runs: [makeRun({ id: activeRunId, ordinal: 1, status: "completed" })],
    });
    // An unawaited command (a dev server) does not hold the thread once its turn ends.
    pendingBackgroundTasks = [{ taskId: "dev-server", kind: "command" }];
    const released = yield* service.readThread(makeScope(), { threadId: parentThreadId });
    expect(released.thread?.status).toBe("completed");

    callerUnavailable = true;
    const denied = yield* service
      .readThread({ ...makeScope(), capabilities: new Set() }, { threadId: parentThreadId })
      .pipe(Effect.flip);
    expect(denied.code).toBe("capability_denied");
    const missingCaller = yield* service
      .readThread(makeScope(), { threadId: parentThreadId })
      .pipe(Effect.flip);
    expect(missingCaller.code).toBe("orchestration_error");
    expect(missingCaller.message).toContain(`Unable to read thread ${parentThreadId}:`);
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("readThread pages cut-off text without splitting an emoji across pages", async () => {
  const text = "a😀bc";
  const itemId = TurnItemId.make("turn-item-mcp-reasoning");
  const projection = {
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const row = {
    position: 0,
    visibility: "local",
    sourceThreadId: parentThreadId,
    sourceItemId: itemId,
    item: {
      type: "reasoning",
      runId: activeRunId,
      status: "completed",
      title: null,
      text,
      updatedAt: now,
    },
  };
  const messageTools = [
    {
      toolName: "send_to_user",
      title: "Tool",
      output: { sentMessage: "A progress update" },
      input: { message: "private request" },
    },
    {
      toolName: "html_render",
      title: "Tool",
      output: { htmlRender: { attachmentId: "note-html", title: "Quarterly report", height: 360 } },
      input: { html: "<script>private content</script>" },
    },
  ].map((item, index) => ({
    ...row,
    position: index,
    sourceItemId: TurnItemId.make(`display-tool:${index}`),
    item: { ...row.item, ...item, type: "dynamic_tool" as const },
  }));
  const rows = [
    row,
    ...Array.from({ length: 11 }, (_, index) => ({
      ...row,
      position: index + 1,
      sourceItemId: TurnItemId.make(`turn-item-mcp-${index}`),
      item: { ...row.item, text: "x".repeat(2_600) },
    })),
  ];

  const layer = layerOrchestratorService.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.unwrap(
          Effect.gen(function* () {
            const projects = yield* ProjectStore.ProjectStoreV2;
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const at = DateTime.formatIso(now);
            yield* projects.apply({
              sequence: 0,
              eventId: EventId.make("project:thread-read"),
              aggregateKind: "project",
              aggregateId: projectId,
              occurredAt: at,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "project.created",
              payload: {
                projectId,
                title: "Thread read",
                workspaceRoot: "/work",
                defaultModelSelection: null,
                scripts: [],
                createdAt: at,
                updatedAt: at,
              },
            });
            yield* store.apply({
              id: EventId.make("thread:thread-read"),
              threadId: parentThreadId,
              type: "thread.created",
              occurredAt: now,
              payload: { ...projection.thread, forkedFrom: null, activeProviderThreadId: null },
            });
            for (const { sourceItemId, item, position } of messageTools) {
              yield* store.apply({
                id: EventId.make(`event:${sourceItemId}`),
                threadId: parentThreadId,
                type: "turn-item.updated",
                occurredAt: now,
                payload: {
                  ...item,
                  status: "completed",
                  id: sourceItemId,
                  threadId: parentThreadId,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: position + 1,
                  startedAt: now,
                  completedAt: now,
                },
              });
            }
            return Layer.mock(ThreadManagementService.ThreadManagementService)({
              searchThread: (input) => store.searchThread(input).pipe(Effect.orDie),
              getTimelinePage: (_threadId, options) => {
                const remaining = (options.view === "messages" ? messageTools : rows).filter(
                  (candidate) =>
                    candidate.position > (options.afterPosition ?? -1) &&
                    (options.itemId === undefined || candidate.sourceItemId === options.itemId),
                );
                return Effect.succeed({
                  items: remaining.slice(
                    0,
                    options.limit,
                  ) as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
                  totalItems: rows.length,
                  hasMore: remaining.length > options.limit,
                  hasEarlier: false,
                });
              },
              getThreadRecords: () => Effect.succeed(projection),
              getProjectThreadRecords: () => Effect.succeed(projection),
              getRunCount: () => Effect.succeed(projection.runs.length),
              getThreadShell: () =>
                Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
            });
          }),
        ).pipe(
          Layer.provide(
            Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
              Layer.provide(SqlitePersistence.layerMemory),
            ),
          ),
        ),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    for (const [maxCharsPerItem, expected] of [
      [2, ["a", "😀", "bc"]],
      [1, ["a", "😀", "b", "c"]],
    ] as const) {
      let textOffset = 0;
      for (const [index, text] of expected.entries()) {
        const result = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          itemId,
          textOffset,
          maxCharsPerItem,
        });
        textOffset += text.length;
        expect(result.items[0]).toMatchObject({
          text,
          textTruncated: index < expected.length - 1,
          nextTextOffset: index < expected.length - 1 ? textOffset : null,
        });
      }
    }
    const messagePage = yield* service.readThread(makeScope(), {
      threadId: parentThreadId,
      view: "messages",
    });
    expect(messagePage.items.map(({ text }) => text)).toEqual([
      "A progress update",
      "Quarterly report",
    ]);
    expect(JSON.stringify(messagePage.items)).not.toMatch(/private content|private request/);
    const toolkit = yield* OrchestratorToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer)),
    );
    for (const [index, query] of ["progress update", "Quarterly report"].entries()) {
      const responses = yield* toolkit
        .handle("hobotnica_thread_read", { threadId: parentThreadId, query })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope()),
        );
      expect(responses.at(-1)?.result).toMatchObject({
        find: { totalMatches: 1, match: { entryId: messageTools[index]?.sourceItemId } },
      });
    }
    const first = yield* service.readThread(makeScope(), {
      threadId: parentThreadId,
      view: "activity",
      omitHeader: true,
    });
    expect(first.thread).toBeUndefined();
    expect(first.recentRuns).toBeUndefined();
    expect(first.items[1]).toMatchObject({
      text: "x".repeat(2_500),
      textTruncated: true,
      nextTextOffset: 2_500,
    });
    expect(first.items).toHaveLength(10);
    expect(first).toMatchObject({ nextPosition: 9, hasMore: true });
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("readThread does not attribute the /compact T3 Code sends before a stale send to the user", async () => {
  const compactRunId = RunId.make("run-mcp-compact-on-return");
  const sendRunId = RunId.make("run-mcp-held-send");
  const compactMessageId = MessageId.make("message-mcp-compact-on-return");
  const sendMessageId = MessageId.make("message-mcp-held-send");
  const projection = {
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [
      makeRun({ id: compactRunId, ordinal: 1, status: "completed" }),
      makeRun({ id: sendRunId, ordinal: 2, status: "completed" }),
    ],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [
      {
        id: compactMessageId,
        threadId: parentThreadId,
        runId: compactRunId,
        role: "user",
        text: "/compact",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        idleCompaction: "onReturn",
      },
      {
        id: sendMessageId,
        threadId: parentThreadId,
        runId: sendRunId,
        role: "user",
        text: "use webgpu",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
    ],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const userRow = (position: number, runId: RunId, messageId: MessageId, text: string) => ({
    position,
    visibility: "visible",
    sourceThreadId: parentThreadId,
    sourceItemId: TurnItemId.make(`turn-item-mcp-user-${position}`),
    item: {
      type: "user_message",
      runId,
      messageId,
      status: "completed",
      title: null,
      text,
      attachments: [],
      updatedAt: now,
    },
  });
  const rows = [
    userRow(0, compactRunId, compactMessageId, "/compact"),
    {
      position: 1,
      visibility: "visible",
      sourceThreadId: parentThreadId,
      sourceItemId: TurnItemId.make("turn-item-mcp-compaction"),
      item: {
        type: "compaction",
        runId: compactRunId,
        status: "completed",
        title: null,
        summary: "Context compacted",
        updatedAt: now,
      },
    },
    userRow(2, sendRunId, sendMessageId, "use webgpu"),
  ];

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getTimelinePage: () =>
            Effect.succeed({
              items: rows as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
              totalItems: rows.length,
              hasMore: false,
              hasEarlier: false,
            }),
          getThreadRecords: () => Effect.succeed(projection),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getRunCount: () => Effect.succeed(projection.runs.length),
          getThreadShell: () =>
            Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    for (const view of ["activity", "messages"] as const) {
      const result = yield* service.readThread(makeScope(), { threadId: parentThreadId, view });
      const fromUser = result.items.filter(
        (item) => item.type === "user_message" && item.createdBy === "user",
      );
      expect(fromUser.map((item) => item.text)).toEqual(["use webgpu"]);
    }
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("reads a child's legacy verification receipt independently of activity text paging", async () => {
  const parent = idleThreadProjection(liveThreadShell(parentThreadId));
  const child = {
    ...liveThreadShell(childThreadId),
    lineage: {
      parentThreadId,
      rootThreadId: parentThreadId,
      relationshipToParent: "subagent" as const,
    },
  };
  const receipt = { threadId: childThreadId, itemId: TurnItemId.make("verify-gate:legacy") };
  const result: VerifyGateResult = {
    gate: "ci",
    definitionHash: "d".repeat(64),
    passed: true,
    verifiedGreen: true,
    exitCode: 0,
    durationMs: 0,
    treeOid: "a".repeat(40),
    submoduleOids: {},
    commitOid: "b".repeat(40),
    headSha: "c".repeat(40),
    scopeId: null,
    runId: childRunId,
    tailOutput: "output ".repeat(1_000),
    consecutiveFailures: 0,
    maxConsecutiveFailures: 3,
  };
  let item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = {
    id: receipt.itemId,
    threadId: childThreadId,
    runId: childRunId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "ci",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: "hobotnica_verify_gate",
    input: { gate: "ci" },
    output: result,
    verificationApprovalAt: DateTime.formatIso(now),
    verifyGate: result,
  };
  let deleted = false;
  let timelineReads = 0;
  const services = Layer.mergeAll(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () => Effect.succeed(parent),
      getThreadShell: (threadId) =>
        Effect.succeed(
          threadId === childThreadId ? { ...child, deletedAt: deleted ? now : null } : null,
        ),
      getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(child)),
      getTimelinePage: (threadId, input) =>
        Effect.sync(() => {
          ++timelineReads;
          expect(threadId).toBe(childThreadId);
          expect(input.itemId).toBe(receipt.itemId);
          return {
            items: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: childThreadId,
                sourceItemId: receipt.itemId,
                item,
              },
            ],
            totalItems: 1,
            hasMore: false,
            hasEarlier: false,
          };
        }),
    }),
    ServerSettings.layerTest(),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(ProjectService.ProjectService)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
    NodeCrypto.layer,
  );
  await Effect.gen(function* () {
    const toolkit = yield* OrchestratorToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer)),
    );
    const read = (scope = makeScope(), textOffset = 0) =>
      toolkit
        .handle("hobotnica_thread_read", {
          ...receipt,
          view: "activity",
          maxCharsPerItem: 1,
          textOffset,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((responses) => responses.at(-1)?.result),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

    const expected = {
      receipt,
      gate: "ci",
      definitionHash: result.definitionHash,
      approvalAt: DateTime.formatIso(now),
      verdict: "green",
      trigger: "agent",
      headSha: result.headSha,
      commitOid: result.commitOid,
    };
    expect(yield* read()).toMatchObject({ items: [{ textTruncated: true, verifyGate: expected }] });
    expect(yield* read(makeScope(), 1)).toMatchObject({
      items: [{ textTruncated: true, verifyGate: expected }],
    });

    item = { ...item, runId: null, verifyGate: { ...result, runId: null, trigger: "operator" } };
    expect(yield* read()).toMatchObject({
      items: [{ runId: null, verifyGate: { ...expected, trigger: "operator" } }],
    });

    expect(yield* read({ ...makeScope(), capabilities: new Set() })).toMatchObject({
      code: "capability_denied",
    });
    deleted = true;
    expect(yield* read()).toMatchObject({ code: "thread_not_found" });
    expect(timelineReads).toBe(3);
  }).pipe(
    Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(services))),
    Effect.runPromise,
  );
});

it("readThread returns the newest items that fit the response budget", async () => {
  const projection = {
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  // A long thread's newest 100 activity items, the read agents make most.
  const rows = Array.from({ length: 100 }, (_, position) => ({
    position,
    visibility: "local",
    sourceThreadId: parentThreadId,
    sourceItemId: TurnItemId.make(`turn-item-mcp-long-${position}`),
    item: {
      type: "reasoning",
      runId: activeRunId,
      status: "completed",
      title: null,
      text: "x".repeat(1_500),
      updatedAt: now,
    },
  }));
  const pageOptions: Array<unknown> = [];

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getTimelinePage: (_threadId, options) => {
            pageOptions.push(options);
            return Effect.succeed({
              items: rows as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
              totalItems: 3_000,
              hasMore: false,
              hasEarlier: true,
            });
          },
          getThreadRecords: () => Effect.succeed(projection),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getRunCount: () => Effect.succeed(projection.runs.length),
          getThreadShell: () =>
            Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const read = {
      threadId: parentThreadId,
      view: "activity" as const,
      limit: 100,
      maxCharsPerItem: 1_500,
    };
    const result = yield* service.readThread(makeScope(), read);
    // An outside MCP client, such as claude.ai, reads without a thread or a link.
    const outside = yield* service.readThread(
      {
        ...makeScope(),
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      },
      read,
    );
    const fromStart = yield* service.readThread(makeScope(), { ...read, afterPosition: -1 });
    const linked = yield* service.readThread(
      {
        ...makeScope(),
        thread: undefined,
        client: {
          sessionId: "laptop",
          label: "T3 Code · laptop",
          access: "auto",
          linked: true,
        },
      },
      read,
    );

    expect(pageOptions).toEqual([
      { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
      { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
      { afterPosition: -1, limit: 100, view: "activity" },
      { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
    ]);
    // Claude Code saves results over ~50k chars of this JSON to a file instead of showing them.
    expect(JSON.stringify(result).length).toBeLessThan(31_000);
    expect(result.items.length).toBeLessThan(100);
    expect(result.items.at(-1)?.position).toBe(99);
    expect(result.earlierPosition).toBe(result.items[0]?.position);
    expect(result.hasMore).toBe(false);
    expect(outside.items.at(-1)?.position).toBe(99);
    expect(outside.earlierPosition).toBe(outside.items[0]?.position);
    expect(outside.hasMore).toBe(false);
    // The t3 thread CLI pages forward from here, following only hasMore.
    expect(fromStart.items[0]?.position).toBe(0);
    expect(fromStart.hasMore).toBe(true);
    expect(fromStart.nextPosition).toBe(fromStart.items.at(-1)?.position);
    expect(linked.items.at(-1)?.position).toBe(99);
    expect(linked.earlierPosition).toBe(linked.items[0]?.position);
    expect(linked.hasMore).toBe(false);
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("readThread bounds activity pages and wave history to fit the MCP response limit", async () => {
  const emptyRollup = {
    runs: 0,
    wallMs: 0,
    turnCount: null,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    usageStatus: "unknown",
    pausedCount: 0,
    ackRuns: 0,
  };
  const projection = {
    runLedger: emptyRollup,
    waveRunLedgers: Object.fromEntries(
      Array.from({ length: 300 }, (_, index) => [`wave:history:${index}`, emptyRollup]),
    ),
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const rows = Array.from({ length: 60 }, (_, position) => ({
    position,
    visibility: "visible",
    sourceThreadId: parentThreadId,
    sourceItemId: TurnItemId.make(`turn-item-mcp-reasoning-${position}`),
    item: {
      type: "reasoning",
      runId: activeRunId,
      status: "completed",
      // Command titles can carry a whole command.
      title: position === 1 ? "標".repeat(60_000) : null,
      text: position === 0 ? "😀a".repeat(30_000) : `${position} `.padEnd(3_000, "x"),
      updatedAt: now,
    },
  }));

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getTimelinePage: (_threadId, options) => {
            const after =
              options.itemId === undefined
                ? rows.filter((row) => row.position > (options.afterPosition ?? -1))
                : rows.filter((row) => row.sourceItemId === options.itemId);
            return Effect.succeed({
              items: after.slice(
                0,
                options.limit,
              ) as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
              totalItems: rows.length,
              hasMore: after.length > options.limit,
              hasEarlier: false,
            });
          },
          getThreadRecords: () => Effect.succeed(projection),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getRunCount: () => Effect.succeed(projection.runs.length),
          getThreadShell: () =>
            Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const positions: Array<number> = [];
    let afterPosition: number | undefined;
    for (let page = 0; page < rows.length; page++) {
      const result = yield* service.readThread(makeScope(), {
        threadId: parentThreadId,
        view: "activity",
        limit: 100,
        maxCharsPerItem: 1_500,
        afterPosition: afterPosition ?? -1,
      });
      expect(Object.keys(result.waveRunLedgers ?? {})).toHaveLength(10);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(30_000);
      if (page === 0) expect(result.hasMore).toBe(true);
      positions.push(...result.items.map((item) => item.position));
      if (!result.hasMore) break;
      afterPosition = result.nextPosition ?? undefined;
    }
    expect(positions).toEqual(rows.map((row) => row.position));

    const longText = rows[0]!.item.text;
    const pages: Array<string> = [];
    let textOffset: number | null = 0;
    while (textOffset !== null) {
      const result: OrchestratorMcpThreadReadResult = yield* service.readThread(makeScope(), {
        threadId: parentThreadId,
        view: "activity",
        itemId: rows[0]!.sourceItemId,
        textOffset,
        maxCharsPerItem: 50_000,
      });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
      const [item] = result.items;
      expect(item?.text?.isWellFormed()).toBe(true);
      pages.push(item!.text!);
      textOffset = item!.nextTextOffset ?? null;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.join("")).toBe(longText);

    (projection.thread as { title: string }).title = "標".repeat(30_000);
    const underHugeTitle = yield* service.readThread(makeScope(), {
      threadId: parentThreadId,
      view: "activity",
      itemId: rows[0]!.sourceItemId,
      maxCharsPerItem: 50_000,
    });
    expect(underHugeTitle.items[0]?.text?.length).toBeGreaterThan(1_000);
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("taskStatus returns task.providerInstanceId rather than the driver kind", async () => {
  const parentProjection = {
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [
      {
        id: taskId,
        threadId: parentThreadId,
        runId: activeRunId,
        parentNodeId: NodeId.make("node-parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: codexDriver,
        providerInstanceId: customCodexInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Inspect the custom instance.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    ],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: {
      ...baseThread({
        threadId: childThreadId,
        title: "Child",
        instanceId: customCodexInstanceId,
        model: "gpt-5.4",
      }),
      lineage: {
        parentThreadId,
        relationshipToParent: "subagent",
        rootThreadId: parentThreadId,
      },
      createdBy: "agent",
    },
    runs: [
      makeRun({
        id: childRunId,
        ordinal: 1,
        status: "running",
        instanceId: customCodexInstanceId,
      }),
    ],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [
      {
        type: "subagent_spawn",
        sourceThreadId: parentThreadId,
        targetThreadId: childThreadId,
        targetRunId: childRunId,
      },
    ],
    subagents: [],
    providerThreads: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getTimelinePage: () =>
            Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
          getThreadRecords: (threadId) => {
            if (threadId === parentThreadId) return Effect.succeed(parentProjection);
            if (threadId === childThreadId) return Effect.succeed(childProjection);
            return Effect.die(`unexpected thread ${threadId}`);
          },
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const result = yield* service.taskStatus(makeScope(), { taskId });
    expect(result.providerInstanceId).toBe(customCodexInstanceId);
    expect(result.providerInstanceId).not.toBe(ProviderInstanceId.make(String(codexDriver)));
    expect(result.status).toBe("running");
    expect(result.taskId).toBe(taskId);
    expect(result.childThreadId).toBe(childThreadId);
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("readThread and sendToThread reach threads in other projects", async () => {
  let parentShell: OrchestrationV2ThreadShell | null = null;
  let parentRuns: ReadonlyArray<unknown> = [
    makeRun({ id: RunId.make("run-parent-live"), ordinal: 1, status: "running" }),
  ];
  const foreignProjectId = ProjectId.make("project-mcp-orchestrator-foreign");
  const foreignThreadId = ThreadId.make("thread-mcp-orchestrator-foreign");
  const parentProjection = {
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    get runs() {
      return parentRuns;
    },
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const foreignProjection = (threadId: ThreadId) =>
    ({
      thread: {
        ...baseThread({
          threadId,
          title: "Foreign",
          instanceId: parentInstanceId,
          model: "gpt-5.4",
        }),
        projectId: foreignProjectId,
      },
      runs: [],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "inherited",
          sourceThreadId: threadId,
          sourceItemId: "item-1",
          item: {
            id: "item-1",
            type: "assistant_message",
            messageId: "assistant-1",
            status: "completed",
            title: null,
            text: "Foreign thread said hello",
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      contextTransfers: [],
      subagents: [],
      updatedAt: now,
    }) as unknown as OrchestrationV2ThreadProjection;

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) => {
            if (threadId === parentThreadId) return Effect.succeed(parentProjection);
            if (threadId === foreignThreadId) return Effect.succeed(foreignProjection(threadId));
            return Effect.die(`unexpected thread ${threadId}`);
          },
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === foreignThreadId
                ? (foreignProjection(threadId).thread as unknown as OrchestrationV2ThreadShell)
                : threadId === parentThreadId
                  ? parentShell
                  : null,
            ),
          getTimelinePage: (threadId) =>
            Effect.succeed({
              items: foreignProjection(threadId).visibleTurnItems,
              totalItems: 1,
              hasMore: false,
              hasEarlier: false,
            }),
          getRunCount: (threadId) => Effect.succeed(foreignProjection(threadId).runs.length),
          getProjectThreadRecords: (input) =>
            input.threadId === foreignThreadId && input.projectId === foreignProjectId
              ? Effect.succeed(foreignProjection(input.threadId))
              : Effect.fail(
                  new ThreadManagementService.ThreadManagementThreadNotFoundError({
                    projectId: input.projectId,
                    threadId: input.threadId,
                  }),
                ),
          sendToThread: () =>
            Effect.succeed({
              run: { id: "run-foreign", status: "queued" },
              delivery: "started",
            } as unknown as ThreadManagementService.ThreadManagementSendResult),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const foreign = yield* service.readThread(makeScope(), { threadId: foreignThreadId });
    expect(foreign.thread?.threadId).toBe(foreignThreadId);
    expect(foreign.thread?.projectId).toBe(foreignProjectId);
    expect(foreign.items.map((item) => item.text)).toEqual(["Foreign thread said hello"]);

    const sent = yield* service.sendToThread(makeScope(), {
      threadId: foreignThreadId,
      message: "hi",
    });
    expect(sent.threadId).toBe(foreignThreadId);

    parentRuns = [];
    yield* service.readThread(makeScope(), { threadId: foreignThreadId });
    const stale = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "hi again" })
      .pipe(Effect.flip);
    expect(stale.code).toBe("parent_not_active");
    const staleInterrupt = yield* service
      .interruptThread(makeScope(), { threadId: foreignThreadId })
      .pipe(Effect.flip);
    expect(staleInterrupt.code).toBe("parent_not_active");

    const backgroundTasks = [
      {
        taskId: "background-subagent",
        kind: "subagent" as const,
        providerInstanceId: parentInstanceId,
      },
    ];
    parentShell = {
      ...liveThreadShell(parentThreadId, { activeRunId: null }),
      pendingBackgroundTasks: backgroundTasks,
    };
    const backgroundSent = yield* service.sendToThread(makeScope(), {
      threadId: foreignThreadId,
      message: "background",
    });
    expect(backgroundSent.threadId).toBe(foreignThreadId);
    const delegate = yield* service
      .delegateTask(makeScope(), { task: "requires a run" })
      .pipe(Effect.flip);
    expect(delegate.code).toBe("parent_not_active");
    const secret = yield* service
      .requestSecret(makeScope(), { label: "Secret", reason: "requires a run" })
      .pipe(Effect.flip);
    expect(secret.code).toBe("parent_not_active");

    parentShell = { ...parentShell, providerInstanceId: customCodexInstanceId };
    const switchedScope = {
      ...makeScope(),
      thread: { ...makeScope().thread!, providerInstanceId: customCodexInstanceId },
    };
    const switched = yield* service
      .sendToThread(switchedScope, { threadId: foreignThreadId, message: "wrong owner" })
      .pipe(Effect.flip);
    expect(switched.code).toBe("parent_not_active");
    const mismatched = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "stale provider" })
      .pipe(Effect.flip);
    expect(mismatched.code).toBe("parent_not_active");

    parentShell = liveThreadShell(parentThreadId);
    const restarted = yield* service.sendToThread(makeScope(), {
      threadId: foreignThreadId,
      message: "new run",
    });
    expect(restarted.threadId).toBe(foreignThreadId);

    parentShell = {
      ...parentShell,
      activeRunId: null,
      pendingBackgroundTasks: backgroundTasks,
      archivedAt: now,
    };
    const archived = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "archived" })
      .pipe(Effect.flip);
    expect(archived.code).toBe("parent_not_active");

    parentShell = { ...parentShell, archivedAt: null, pendingBackgroundTasks: [] };
    const stopped = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "after stop" })
      .pipe(Effect.flip);
    expect(stopped.code).toBe("parent_not_active");
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("requestSecret saves a pasted value to a file without opening a card", async () => {
  const projection = {
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [{ ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId }],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const dispatched: Array<unknown> = [];
  const saved: Array<{
    readonly requestNamespace: string;
    readonly requestKey: string;
    readonly value: string;
  }> = [];
  const file = "/home/user/.t3/userdata/secrets/files/0123456789abcdef0123456789abcdef";

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            threadId === parentThreadId
              ? Effect.succeed(projection)
              : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? (projection.thread as unknown as OrchestrationV2ThreadShell)
                : null,
            ),
          dispatch: (command) => Effect.sync(() => void dispatched.push(command) as never),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({
          savePasted: (input) =>
            Effect.sync(() => {
              saved.push({
                requestNamespace: input.requestNamespace,
                requestKey: input.requestKey,
                value: input.value,
              });
              return file;
            }),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        NodeCrypto.layer,
      ),
    ),
  );
  const counted = Metric.snapshot.pipe(
    Effect.map((snapshots) => {
      const found = snapshots.find(
        (snapshot) =>
          snapshot.id === "hobotnica_secret_requests_total" &&
          snapshot.attributes?.status === "saved_pasted",
      );
      return found?.type === "Counter" ? Number(found.state.count) : 0;
    }),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const before = yield* counted;
    const result = yield* service.requestSecret(makeScope(), {
      label: "Pixel PIN",
      reason: "Unlocks the test phone.",
      value: "482916",
      clientRequestId: "pin-1",
    });
    expect(result).toEqual({ status: "saved", file });
    expect(JSON.stringify(result)).not.toContain("482916");
    expect(saved).toEqual([
      {
        requestNamespace: "provider-session-mcp-orchestrator-detail",
        requestKey: "pin-1",
        value: "482916",
      },
    ]);
    expect(dispatched).toEqual([]);
    expect((yield* counted) - before).toBe(1);

    const asRef = yield* service
      .requestSecret(makeScope(), {
        label: "Pixel PIN",
        reason: "Unlocks the test phone.",
        value: "482916",
        delivery: "secretRef",
      })
      .pipe(Effect.flip);
    expect(asRef.code).toBe("invalid_request");
    expect(asRef.message).not.toContain("482916");
    expect(saved).toHaveLength(1);
    expect(dispatched).toEqual([]);
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("requestSecret returns unsaved notes and replays a legacy saved card as a secretRef", async () => {
  const outcomes = ["declined", "cancelled", "pending", "saved"] as const;
  const results = await Effect.forEach(outcomes, (outcome) => {
    const dispatched: Array<{
      readonly type: string;
      readonly turnItemId?: string;
      readonly secretStatus?: string;
    }> = [];
    const projection = () => {
      const card = dispatched.find((command) => command.type === "secret_request.record");
      return {
        thread: baseThread({
          threadId: parentThreadId,
          title: "Parent",
          instanceId: parentInstanceId,
          model: "gpt-5.4",
        }),
        runs: [
          { ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId },
        ],
        visibleTurnItems: [],
        turnItems:
          card === undefined
            ? []
            : [
                {
                  type: "secret_request",
                  id: card.turnItemId,
                  nodeId: taskId,
                  secretStatus: outcome,
                  ...(outcome === "saved" ? {} : { delivery: "file" }),
                },
              ],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        contextTransfers: [],
        subagents: [],
        updatedAt: now,
      } as unknown as OrchestrationV2ThreadProjection;
    };
    const layer = layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.sync(projection),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            getThreadShell: () =>
              Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
            dispatch: (command) => Effect.sync(() => void dispatched.push(command) as never),
          } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({
            savedRef: () => Effect.succeedSome(SecretRef.make("secretref:legacy")),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          NodeCrypto.layer,
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const request = yield* service
        .requestSecret(makeScope(), {
          label: "Staging password",
          reason: "Signs in the QA account.",
          ...(outcome === "saved" ? { clientRequestId: "legacy-card" } : { delivery: "file" }),
          timeoutMs: 1_000,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      const result = yield* Fiber.join(request);
      return { result, recorded: dispatched.map((command) => command.secretStatus) };
    }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())));
  }).pipe(Effect.runPromise);

  expect(results).toEqual([
    {
      result: { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined },
      recorded: ["pending"],
    },
    {
      result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
      recorded: ["pending"],
    },
    {
      result: { status: "timed_out", note: SECRET_REQUEST_UNSAVED_NOTE.timed_out },
      recorded: ["pending", "cancelled"],
    },
    {
      result: { status: "saved", secretRef: "secretref:legacy" },
      recorded: ["pending"],
    },
  ]);
});

it("requestSecret cancels its card when a steering restart supersedes the request", async () => {
  const originalRoot = NodeId.make("node-mcp-secret-root-original");
  const steeredRoot = NodeId.make("node-mcp-secret-root-steered");
  const dispatched: Array<{
    readonly type: string;
    readonly turnItemId?: TurnItemId;
    readonly nodeId?: NodeId;
    readonly secretStatus?: string;
    readonly delivery?: string;
  }> = [];
  let steered = false;
  const projection = () => {
    const card = dispatched.find(
      (command) => command.type === "secret_request.record" && command.secretStatus === "pending",
    );
    return {
      thread: baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      }),
      runs: [
        {
          ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
          rootNodeId: steered ? steeredRoot : originalRoot,
          activeAttemptId: RunAttemptId.make("attempt-mcp-secret-original"),
        },
      ],
      visibleTurnItems: [],
      turnItems:
        card === undefined
          ? []
          : [{ type: "secret_request", id: card.turnItemId, secretStatus: "pending" }],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      contextTransfers: [],
      subagents: [],
      updatedAt: now,
    } as unknown as OrchestrationV2ThreadProjection;
  };
  await Effect.gen(function* () {
    const subscribed = yield* Deferred.make<void>();
    const steer = yield* Deferred.make<void>();
    const layer = layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.sync(projection),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () =>
              Stream.fromEffect(
                Deferred.succeed(subscribed, undefined).pipe(
                  Effect.andThen(Deferred.await(steer)),
                  Effect.map(
                    () =>
                      ({
                        sequence: 1,
                        commandId: null,
                        event: {
                          id: EventId.make("secret-request-steer"),
                          type: "run.updated",
                          threadId: parentThreadId,
                          occurredAt: now,
                          payload: projection().runs[0]!,
                        },
                      }) as const,
                  ),
                ),
              ),
            getThreadShell: () =>
              Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command as (typeof dispatched)[number]);
                return undefined as never;
              }),
          } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          NodeCrypto.layer,
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const waiting = yield* service
        .requestSecret(makeScope(), {
          label: "Booking details",
          reason: "To check the passenger in.",
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      steered = true;
      yield* Deferred.succeed(steer, undefined);
      const result = yield* Fiber.join(waiting);
      // The wait ended the moment its attempt was superseded instead of blocking
      // the agent's turn until the timeout, and the card closed with it.
      expect(result).toEqual({ status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled });
      const records = dispatched.filter((command) => command.type === "secret_request.record");
      expect(records.map((command) => command.secretStatus)).toEqual(["pending", "cancelled"]);
      expect(records.every((command) => command.nodeId === originalRoot)).toBe(true);
      expect(records.map((command) => command.delivery)).toEqual(["file", "file"]);
    }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())));
  }).pipe(Effect.runPromise);
});

it("requestSecret closes its card when the call is aborted while the card is being recorded", async () => {
  const statuses: Array<string> = [];
  const projection = () =>
    ({
      thread: baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      }),
      runs: [
        { ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId },
      ],
      visibleTurnItems: [],
      turnItems: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      contextTransfers: [],
      subagents: [],
      updatedAt: now,
    }) as unknown as OrchestrationV2ThreadProjection;

  await Effect.gen(function* () {
    const recorded = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const layer = layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.sync(projection),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            getThreadShell: () =>
              Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
            // The pending card is stored before the dispatch returns to the caller.
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type !== "secret_request.record") return {} as never;
                statuses.push(command.secretStatus);
                if (command.secretStatus === "pending") {
                  yield* Deferred.succeed(recorded, undefined);
                  yield* Deferred.await(release);
                }
                return {} as never;
              }),
          } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          NodeCrypto.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const request = yield* service
        .requestSecret(makeScope(), {
          label: "Staging password",
          reason: "Signs in the QA account.",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(recorded);
      const abort = yield* Fiber.interrupt(request).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(abort);
    }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())));
  }).pipe(Effect.runPromise);

  expect(statuses).toEqual(["pending", "cancelled"]);
});

it("requestSecret delivers a fields card as one file per field", async () => {
  const dispatched: Array<{
    readonly type: string;
    readonly turnItemId?: string;
    readonly secretStatus?: string;
    readonly delivery?: string | undefined;
  }> = [];
  const files = {
    email: "/home/user/.t3/userdata/secrets/files/0123456789abcdef0123456789abcdef",
    password: "/home/user/.t3/userdata/secrets/files/fedcba9876543210fedcba9876543210",
  };
  const secretRefs = {
    email: SecretRef.make("ref-email"),
    password: SecretRef.make("ref-password"),
  };
  const projection = () => {
    const card = dispatched.filter((command) => command.type === "secret_request.record").at(-1);
    return {
      thread: baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      }),
      runs: [
        { ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId },
      ],
      visibleTurnItems: [],
      turnItems:
        card === undefined
          ? []
          : [
              {
                type: "secret_request",
                id: card.turnItemId,
                secretStatus: "saved",
                delivery: card.delivery,
              },
            ],
      runtimeRequests: [],
      messages: [],
      contextTransfers: [],
      subagents: [],
      updatedAt: now,
    } as unknown as OrchestrationV2ThreadProjection;
  };
  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.sync(projection),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.never,
          getThreadShell: () =>
            Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
          dispatch: (command) => Effect.sync(() => void dispatched.push(command) as never),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({
          saveToFile: () => Effect.succeed({ files }),
          savedRefs: () => Effect.succeed(secretRefs),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        NodeCrypto.layer,
      ),
    ),
  );
  const fields = [
    { name: "email", label: "Email", secret: false },
    { name: "password", label: "Password" },
  ];

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const refused = yield* service
      .requestSecret(makeScope(), {
        label: "Staging login",
        reason: "Signs in the QA account.",
        fields,
        value: "pw",
      })
      .pipe(Effect.flip);
    expect(refused.code).toBe("invalid_request");
    expect(dispatched).toEqual([]);

    const result = yield* service.requestSecret(makeScope(), {
      label: "Staging login",
      reason: "Signs in the QA account.",
      fields,
    });
    expect(result).toEqual({ status: "saved", files });
    expect(dispatched[0]).toMatchObject({
      type: "secret_request.record",
      secretStatus: "pending",
      delivery: "file",
      fields,
    });
    expect(
      yield* service.requestSecret(makeScope(), {
        label: "Staging login",
        reason: "Signs in the QA account.",
        fields,
        delivery: "secretRef",
      }),
    ).toEqual({ status: "saved", secretRefs });
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it.each([false, true])(
  "recovers a wrapped overflow on the original deadline and honors a save racing the timeout (%s)",
  async (saveOnClose) => {
    await Effect.gen(function* () {
      const firstListen = yield* Deferred.make<void>();
      const overflow = yield* Deferred.make<void>();
      const secondListen = yield* Deferred.make<void>();
      const cardWrites: string[] = [];
      const order: string[] = [];
      const cursors: number[] = [];
      let sequence = 10;
      let card: { id: TurnItemId; status: "pending" | "saved" | "cancelled" } | undefined;
      const run = {
        ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
        rootNodeId: taskId,
      };
      const thread = baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      });
      const layer = layerOrchestratorService.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(thread as unknown as OrchestrationV2ThreadShell),
              getThreadEventSequence: () =>
                Effect.sync(() => {
                  order.push(`cursor:${sequence}`);
                  return sequence;
                }),
              getThreadRecords: (_id, fields) =>
                Effect.sync(() => {
                  if (fields.some((field) => field === "turnItems")) order.push("projection");
                  return {
                    thread,
                    runs: [run],
                    turnItems:
                      card === undefined
                        ? []
                        : [
                            {
                              type: "secret_request",
                              id: card.id,
                              nodeId: taskId,
                              secretStatus: card.status,
                              referenceDelivery: true,
                            },
                          ],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.sync(() => {
                  if (command.type !== "secret_request.record") return undefined as never;
                  cardWrites.push(command.secretStatus);
                  if (command.secretStatus === "pending")
                    card = { id: command.turnItemId, status: "pending" };
                  if (command.secretStatus === "cancelled" && card?.status === "pending") {
                    card.status = saveOnClose ? "saved" : "cancelled";
                  }
                  return undefined as never;
                }),
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Effect.gen(function* () {
                    cursors.push(input?.afterSequence ?? -1);
                    if (cursors.length === 1) {
                      yield* Deferred.succeed(firstListen, undefined);
                      yield* Deferred.await(overflow);
                      return Stream.fail(
                        new Orchestrator.OrchestratorDomainEventStreamError({
                          cause: new EventSinkStreamError({
                            cause: new LiveStreamBufferError({ message: "buffer is full" }),
                          }),
                        }),
                      );
                    }
                    yield* Deferred.succeed(secondListen, undefined);
                    return Stream.never;
                  }),
                ),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({
              savedRef: () => Effect.succeedSome(SecretRef.make("secret-ref:saved")),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            NodeCrypto.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const input = {
          label: "Password",
          reason: "QA",
          clientRequestId: "shared-wait",
          delivery: "secretRef",
          timeoutMs: 1_000,
        } as const;
        const first = yield* service.requestSecret(makeScope(), input).pipe(Effect.forkChild);
        yield* Deferred.await(firstListen);
        expect(order).toEqual(["cursor:10", "projection", "projection"]);
        const joined = yield* service
          .requestSecret(makeScope(), { ...input, timeoutMs: 60_000 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        for (const change of [
          { delivery: "file" as const },
          { fields: [{ name: "token", label: "Token" }] },
        ]) {
          const mismatch = yield* service
            .requestSecret(makeScope(), { ...input, ...change })
            .pipe(Effect.flip);
          expect(mismatch.code).toBe("invalid_request");
        }
        yield* TestClock.adjust(600);
        yield* Fiber.interrupt(first);
        expect(cardWrites).toEqual(["pending"]);
        expect(order).toEqual(["cursor:10", "projection", "projection"]);
        sequence = 29;
        yield* Deferred.succeed(overflow, undefined);
        yield* Deferred.await(secondListen);
        expect(cursors).toEqual([10, 29]);
        expect(order.slice(-2)).toEqual(["cursor:29", "projection"]);
        yield* TestClock.adjust(399);
        expect(cardWrites).toEqual(["pending"]);
        yield* TestClock.adjust(1);
        expect(yield* Fiber.join(joined)).toEqual(
          saveOnClose
            ? { status: "saved", secretRef: "secret-ref:saved" }
            : { status: "timed_out", note: SECRET_REQUEST_UNSAVED_NOTE.timed_out },
        );
        expect(cardWrites).toEqual(["pending", "cancelled"]);
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())));
    }).pipe(Effect.runPromise);
  },
);
