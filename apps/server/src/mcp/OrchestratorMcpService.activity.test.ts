import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestratorMcpThreadReadPage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  SECRET_REQUEST_UNSAVED_NOTE,
  SecretRef,
  ThreadId,
  type ThreadPullRequestLink,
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
import { expect, it } from "@effect/vitest";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import {
  OrchestratorDomainEventStreamError,
  OrchestratorProjectionError,
} from "../orchestration-v2/orchestrator/errors.ts";
import { EventSinkStreamError } from "../orchestration-v2/EventSink.ts";
import { LiveStreamBufferError } from "../orchestration-v2/LiveStreamBudget.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import {
  layerOrchestratorService,
  makeScope,
  makeThreadProjection,
  makeThreadShell,
  makeContextTransfer,
} from "./OrchestratorMcpService.testkit.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import {
  events,
  runFixture,
  turnItemFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";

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

const scope = makeScope({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-detail",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-detail",
    providerInstanceId: parentInstanceId,
  },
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
  readonly threadId?: ThreadId;
}) {
  return runFixture({
    id: input.id,
    ordinal: input.ordinal,
    status: input.status,
    threadId: input.threadId ?? parentThreadId,
    userMessageId: MessageId.make(`message:${input.id}`),
    modelSelection: {
      instanceId: input.instanceId ?? parentInstanceId,
      model: "gpt-5.4",
    },
    providerInstanceId: input.instanceId ?? parentInstanceId,
    requestedAt: now,
    startedAt: input.status === "cancelled" || input.status === "queued" ? null : now,
    completedAt: input.status === "cancelled" || input.status === "completed" ? now : null,
  });
}

const timelineItemFields = (id: TurnItemId, position: number, runId = activeRunId) => ({
  id,
  threadId: parentThreadId,
  runId,
  nodeId: null,
  ordinal: position + 1,
  status: "completed" as const,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const timelineRow = <Item extends OrchestrationV2TurnItem>(position: number, item: Item) => ({
  position,
  visibility: "local" as const,
  sourceThreadId: parentThreadId,
  sourceItemId: item.id,
  item,
});

it.effect(
  "readThread preserves caller access errors and prefers activity-run status over a newer cancelled queued run",
  () => {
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
    const pullRequestLink = (
      number: number,
      state: "open" | "merged",
      watched: boolean,
    ): ThreadPullRequestLink => ({
      host: "github.com",
      repository: "acme/web",
      number,
      url: `https://github.com/acme/web/pull/${number}`,
      source: "agent",
      linkedAt: `2026-08-04T11:0${number}:00.000Z`,
      snapshot: {
        state,
        title: `Pull request ${number}`,
        headBranch: "feature",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: "2026-08-04T11:30:00.000Z",
      },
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
    const projection = makeThreadProjection({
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
      updatedAt: now,
    });

    const layer = layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getTimelinePage: () =>
              Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
            getThreadRecords: (threadId) =>
              callerUnavailable
                ? Effect.fail(
                    new OrchestratorProjectionError({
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
                      ? makeThreadShell({
                          ...projection.thread,
                          blockedOnThreadWait: true,
                          pendingBackgroundTasks,
                        })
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

    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.readThread(scope, { threadId: parentThreadId });
      expect(result.thread?.status).toBe("running");
      expect(result.thread?.latestRunId).toBe(cancelledRunId);
      expect(result.thread?.activeRunId).toBe(activeRunId);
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
      const laterPage = yield* service.readThread(scope, {
        threadId: parentThreadId,
        afterPosition: 0,
      });
      expect(laterPage.thread?.pullRequests).toBeUndefined();
      expect(laterPage.thread?.pullRequestCount).toBe(8);
      // A read from past the tail is the newest page, which a linked environment asks for.
      const newestPage = yield* service.readThread(scope, {
        threadId: parentThreadId,
        beforePosition: Number.MAX_SAFE_INTEGER,
      });
      expect(newestPage.thread?.pullRequests?.map((link) => link.number)).toEqual([2, 8, 7, 6, 5]);

      Object.assign(projection, {
        runs: [makeRun({ id: activeRunId, ordinal: 1, status: "completed" })],
      });
      const awaiting = yield* service.readThread(scope, { threadId: parentThreadId });
      expect(awaiting.thread?.status).toBe("waiting");

      Object.assign(projection, {
        runs: [makeRun({ id: activeRunId, ordinal: 1, status: "failed" })],
      });
      const failed = yield* service.readThread(scope, { threadId: parentThreadId });
      expect(failed.thread?.status).toBe("failed");

      Object.assign(projection, {
        runs: [makeRun({ id: activeRunId, ordinal: 1, status: "completed" })],
      });
      // An unawaited command (a dev server) does not hold the thread once its turn ends.
      pendingBackgroundTasks = [{ taskId: "dev-server", kind: "command" }];
      const released = yield* service.readThread(scope, { threadId: parentThreadId });
      expect(released.thread?.status).toBe("completed");

      callerUnavailable = true;
      const denied = yield* service
        .readThread({ ...scope, capabilities: new Set() }, { threadId: parentThreadId })
        .pipe(Effect.flip);
      expect(denied.code).toBe("capability_denied");
      const missingCaller = yield* service
        .readThread(scope, { threadId: parentThreadId })
        .pipe(Effect.flip);
      expect(missingCaller.code).toBe("orchestration_error");
      expect(missingCaller.message).toContain(`Unable to read thread ${parentThreadId}:`);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("readThread pages matching excerpts and preserves emoji across text pages", () => {
  let timelineReads = 0;
  const text = "a😀bc";
  const itemId = TurnItemId.make("turn-item-mcp-reasoning");
  const projection = makeThreadProjection({
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
    updatedAt: now,
  });
  const row = timelineRow(
    0,
    turnItemFixture({
      ...timelineItemFields(itemId, 0),
      type: "reasoning",
      text,
      streaming: false,
    }),
  );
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
  ].map((item, index) =>
    timelineRow(
      index,
      turnItemFixture({
        ...timelineItemFields(TurnItemId.make(`display-tool:${index}`), index),
        ...item,
        type: "dynamic_tool",
      }),
    ),
  );
  const rows = [
    row,
    ...Array.from({ length: 11 }, (_, index) =>
      timelineRow(
        index + 1,
        turnItemFixture({
          ...timelineItemFields(TurnItemId.make(`turn-item-mcp-${index}`), index + 1),
          type: "reasoning",
          text: "x".repeat(2_600),
          streaming: false,
        }),
      ),
    ),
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
            for (let i = 0; i < 23; i++) {
              yield* store.apply({
                id: EventId.make(`match:${i}`),
                threadId: parentThreadId,
                type: "turn-item.updated",
                occurredAt: now,
                payload: turnItemFixture({
                  ...timelineItemFields(TurnItemId.make(`item:${i}`), i + 2),
                  runId: null,
                  type: "assistant_message",
                  streaming: false,
                  messageId: MessageId.make(`message:${i}`),
                  text: `${"Long introduction. ".repeat(150)}Needle ${i} [notes](https://example.test/private)`,
                }),
              });
            }
            for (const { sourceItemId, item } of messageTools) {
              yield* store.apply({
                id: EventId.make(`event:${sourceItemId}`),
                threadId: parentThreadId,
                type: "turn-item.updated",
                occurredAt: now,
                payload: { ...item, runId: null },
              });
            }
            return Layer.mock(ThreadManagementService.ThreadManagementService)({
              searchThread: (input) => store.searchThread(input).pipe(Effect.orDie),
              getTimelinePage: (_threadId, options) => {
                timelineReads++;
                const remaining = (options.view === "messages" ? messageTools : rows).filter(
                  (candidate) =>
                    candidate.position > (options.afterPosition ?? -1) &&
                    (options.itemId === undefined || candidate.sourceItemId === options.itemId),
                );
                return Effect.succeed({
                  items: remaining.slice(0, options.limit),
                  totalItems: rows.length,
                  hasMore: remaining.length > options.limit,
                  hasEarlier: false,
                });
              },
              getThreadRecords: () => Effect.succeed(projection),
              getProjectThreadRecords: () => Effect.succeed(projection),
              getRunCount: () => Effect.succeed(projection.runs.length),
              getThreadShell: () => Effect.succeed(makeThreadShell(projection.thread)),
            });
          }),
        ).pipe(
          Layer.provide(
            Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
              Layer.provide(SqliteTestkit.layerMemory),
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

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    for (const [maxCharsPerItem, expected] of [
      [2, ["a", "😀", "bc"]],
      [1, ["a", "😀", "b", "c"]],
    ] as const) {
      let textOffset = 0;
      for (const [index, text] of expected.entries()) {
        const result = yield* service.readThread(scope, {
          threadId: parentThreadId,
          view: "activity",
          itemId,
          textOffset,
          maxCharsPerItem,
        });
        textOffset += text.length;
        const more = index < expected.length - 1;
        expect(result.items[0]?.text).toBe(text);
        expect(result.items[0]?.textTruncated).toBe(more ? true : undefined);
        expect(result.items[0]?.nextTextOffset).toBe(more ? textOffset : undefined);
      }
    }
    const messagePage = yield* service.readThread(scope, {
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
    const beforeQuery = timelineReads;
    for (const [index, query] of ["progress update", "Quarterly report"].entries()) {
      const responses = yield* toolkit
        .handle("hobotnica_thread_read", { threadId: parentThreadId, query })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      expect(responses.at(-1)?.result).toMatchObject({
        find: { totalMatches: 1, match: { entryId: messageTools[index]?.sourceItemId } },
        items: [
          { itemId: messageTools[index]?.sourceItemId, text: expect.stringContaining(query) },
        ],
      });
    }
    const options = {
      threadId: parentThreadId,
      query: "needle",
      limit: 100,
      omitHeader: true,
      maxCharsPerItem: 60,
    };
    const matches = yield* service.readThread(scope, options);
    expect(matches.find?.totalMatches).toBe(23);
    expect(matches.items).toHaveLength(17);
    expect(matches.hasMore).toBe(true);
    const rest = yield* service.readThread(scope, {
      ...options,
      afterPosition: matches.nextPosition!,
    });
    expect(rest.hasMore).toBe(false);
    expect(rest.find?.activeIndex).toBe(17);
    expect(rest.find?.match?.entryId).toBe("message:17");
    const found = [...matches.items, ...rest.items];
    expect(found.map((item) => item.itemId)).toEqual(
      Array.from({ length: 23 }, (_, i) => `item:${i}`),
    );
    for (const hit of found) {
      expect(hit.text).toContain("Needle");
      expect(hit.text!.length).toBeLessThanOrEqual(60);
      expect(hit.text).not.toContain("private");
    }
    expect((yield* service.readThread(scope, { ...options, query: "absent" })).items).toEqual([]);
    expect(
      (yield* service.readThread(scope, { ...options, itemTypes: ["user_message"] })).items,
    ).toEqual([]);
    const previous = yield* service.readThread(scope, {
      ...options,
      beforePosition: rest.earlierPosition!,
    });
    expect(previous.items).toEqual(matches.items);
    expect(timelineReads).toBe(beforeQuery);
    const first = yield* service.readThread(scope, {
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
  }).pipe(Effect.provide(layer));
});

it.effect(
  "readThread does not attribute the /compact T3 Code sends before a stale send to the user",
  () => {
    const compactRunId = RunId.make("run-mcp-compact-on-return");
    const sendRunId = RunId.make("run-mcp-held-send");
    const compactMessageId = MessageId.make("message-mcp-compact-on-return");
    const sendMessageId = MessageId.make("message-mcp-held-send");
    const projection = makeThreadProjection({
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
      updatedAt: now,
    });
    const userRow = (position: number, runId: RunId, messageId: MessageId, text: string) =>
      timelineRow(
        position,
        turnItemFixture({
          ...timelineItemFields(TurnItemId.make(`turn-item-mcp-user-${position}`), position, runId),
          type: "user_message",
          messageId,
          text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
        }),
      );
    const rows = [
      userRow(0, compactRunId, compactMessageId, "/compact"),
      timelineRow(
        1,
        turnItemFixture({
          ...timelineItemFields(TurnItemId.make("turn-item-mcp-compaction"), 1, compactRunId),
          type: "compaction",
          driver: null,
          summary: "Context compacted",
        }),
      ),
      userRow(2, sendRunId, sendMessageId, "use webgpu"),
    ];

    const layer = layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getTimelinePage: () =>
              Effect.succeed({
                items: rows,
                totalItems: rows.length,
                hasMore: false,
                hasEarlier: false,
              }),
            getThreadRecords: () => Effect.succeed(projection),
            getProjectThreadRecords: () => Effect.succeed(projection),
            getRunCount: () => Effect.succeed(projection.runs.length),
            getThreadShell: () => Effect.succeed(makeThreadShell(projection.thread)),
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

    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      for (const view of ["activity", "messages"] as const) {
        const result = yield* service.readThread(scope, { threadId: parentThreadId, view });
        const fromUser = result.items.filter(
          (item) => item.type === "user_message" && item.createdBy === "user",
        );
        expect(fromUser.map((item) => item.text)).toEqual(["use webgpu"]);
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect("reads a child's removed verify gate item as a plain tool item across text pages", () => {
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
  const result = {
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
  const item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = turnItemFixture({
    id: receipt.itemId,
    threadId: childThreadId,
    runId: childRunId,
    nodeId: null,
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
  });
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
  return Effect.gen(function* () {
    const toolkit = yield* OrchestratorToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer)),
    );
    const read = (caller = scope, textOffset = 0) =>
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
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        );

    for (const textOffset of [0, 1]) {
      const page = yield* read(scope, textOffset);
      expect(page).toMatchObject({ items: [{ textTruncated: true, type: "dynamic_tool" }] });
      expect(page).not.toHaveProperty("items.0.verifyGate");
    }

    expect(yield* read({ ...scope, capabilities: new Set() })).toMatchObject({
      code: "capability_denied",
    });
    deleted = true;
    expect(yield* read()).toMatchObject({ code: "thread_not_found" });
    expect(timelineReads).toBe(2);
  }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(services))));
});

it.effect("readThread returns the newest items that fit the response budget", () => {
  const projection = makeThreadProjection({
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
    updatedAt: now,
  });
  // A long thread's newest 100 activity items, the read agents make most.
  const rows = Array.from({ length: 100 }, (_, position) =>
    timelineRow(
      position,
      turnItemFixture({
        ...timelineItemFields(TurnItemId.make(`turn-item-mcp-long-${position}`), position),
        type: "reasoning",
        text: "x".repeat(1_500),
        streaming: false,
      }),
    ),
  );
  const pageOptions: Array<unknown> = [];

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getTimelinePage: (_threadId, options) => {
            pageOptions.push(options);
            return Effect.succeed({
              items: rows,
              totalItems: 3_000,
              hasMore: false,
              hasEarlier: true,
            });
          },
          getThreadRecords: () => Effect.succeed(projection),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getRunCount: () => Effect.succeed(projection.runs.length),
          getThreadShell: () => Effect.succeed(makeThreadShell(projection.thread)),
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

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const read = {
      threadId: parentThreadId,
      view: "activity" as const,
      limit: 100,
      maxCharsPerItem: 1_500,
    };
    const result = yield* service.readThread(scope, read);
    // An outside MCP client, such as claude.ai, reads without a thread or a link.
    const outside = yield* service.readThread(
      {
        ...scope,
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      },
      read,
    );
    const fromStart = yield* service.readThread(scope, { ...read, afterPosition: -1 });
    const linked = yield* service.readThread(
      {
        ...scope,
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

    // Only an agent's page is short, so it holds more items.
    expect(result.items.length).toBeGreaterThan(outside.items.length);
    expect(result.items.at(-1)).toEqual({
      position: 99,
      itemId: rows[99]!.sourceItemId,
      runId: activeRunId,
      type: "reasoning",
      text: "x".repeat(1_500),
      updatedAt: expect.any(String),
    });
    for (const full of [outside, linked]) {
      expect(full.items.at(-1)).toMatchObject({
        visibility: "local",
        sourceThreadId: parentThreadId,
        messageId: null,
        createdBy: null,
        creationSource: null,
        status: "completed",
        title: null,
        textTruncated: false,
        nextTextOffset: null,
      });
      expect(full.thread).toMatchObject({ settled: false, archived: false, branch: null });
    }
  }).pipe(Effect.provide(layer));
});

it.effect("readThread bounds activity pages and wave history to fit the MCP response limit", () => {
  const emptyRollup = {
    runs: 0,
    wallMs: 0,
    turnCount: null,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    usageStatus: "unknown" as const,
    pausedCount: 0,
    ackRuns: 0,
  };
  const projection = makeThreadProjection({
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
    updatedAt: now,
  });
  const rows = Array.from({ length: 60 }, (_, position) =>
    timelineRow(
      position,
      turnItemFixture({
        ...timelineItemFields(TurnItemId.make(`turn-item-mcp-reasoning-${position}`), position),
        type: "reasoning",
        // Command titles can carry a whole command.
        title: position === 1 ? "標".repeat(60_000) : null,
        text: position === 0 ? "😀a".repeat(30_000) : `${position} `.padEnd(3_000, "x"),
        streaming: false,
      }),
    ),
  );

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
              items: after.slice(0, options.limit),
              totalItems: rows.length,
              hasMore: after.length > options.limit,
              hasEarlier: false,
            });
          },
          getThreadRecords: () => Effect.succeed(projection),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getRunCount: () => Effect.succeed(projection.runs.length),
          getThreadShell: () => Effect.succeed(makeThreadShell(projection.thread)),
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

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const positions: Array<number> = [];
    let afterPosition: number | undefined;
    for (let page = 0; page < rows.length; page++) {
      const result = yield* service.readThread(scope, {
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
      const result: OrchestratorMcpThreadReadPage = yield* service.readThread(scope, {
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
    const underHugeTitle = yield* service.readThread(scope, {
      threadId: parentThreadId,
      view: "activity",
      itemId: rows[0]!.sourceItemId,
      maxCharsPerItem: 50_000,
    });
    expect(underHugeTitle.items[0]?.text?.length).toBeGreaterThan(1_000);
  }).pipe(Effect.provide(layer));
});

it.effect("taskStatus returns task.providerInstanceId rather than the driver kind", () => {
  const parentProjection = makeThreadProjection({
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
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
  });

  const childProjection = makeThreadProjection({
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
        threadId: childThreadId,
        ordinal: 1,
        status: "running",
        instanceId: customCodexInstanceId,
      }),
    ],
    contextTransfers: [
      makeContextTransfer({
        type: "subagent_spawn",
        sourceThreadId: parentThreadId,
        targetThreadId: childThreadId,
        targetRunId: childRunId,
      }),
    ],
    updatedAt: now,
  });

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

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const result = yield* service.taskStatus(scope, { taskId });
    expect(result.providerInstanceId).toBe(customCodexInstanceId);
    expect(result.providerInstanceId).not.toBe(ProviderInstanceId.make(String(codexDriver)));
    expect(result.status).toBe("running");
    expect(result.taskId).toBe(taskId);
    expect(result.childThreadId).toBe(childThreadId);
  }).pipe(Effect.provide(layer));
});

it.effect("readThread and sendToThread reach threads in other projects", () => {
  let parentShell: OrchestrationV2ThreadShell | null = null;
  let parentRuns: ReadonlyArray<OrchestrationV2Run> = [
    makeRun({ id: RunId.make("run-parent-live"), ordinal: 1, status: "running" }),
  ];
  const foreignProjectId = ProjectId.make("project-mcp-orchestrator-foreign");
  const foreignThreadId = ThreadId.make("thread-mcp-orchestrator-foreign");
  const parentProjection = () =>
    makeThreadProjection({
      thread: baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      }),
      runs: parentRuns,
      updatedAt: now,
    });
  const foreignProjection = (threadId: ThreadId) =>
    makeThreadProjection({
      thread: {
        ...baseThread({
          threadId,
          title: "Foreign",
          instanceId: parentInstanceId,
          model: "gpt-5.4",
        }),
        projectId: foreignProjectId,
      },
      visibleTurnItems: [
        {
          position: 0,
          visibility: "inherited",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("item-1"),
          item: turnItemFixture({
            id: TurnItemId.make("item-1"),
            type: "assistant_message",
            messageId: MessageId.make("assistant-1"),
            threadId,
            runId: null,
            nodeId: null,
            ordinal: 1,
            startedAt: null,
            completedAt: now,
            streaming: false,
            status: "completed",
            title: null,
            text: "Foreign thread said hello",
            updatedAt: now,
          }),
        },
      ],
      updatedAt: now,
    });

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) => {
            if (threadId === parentThreadId) return Effect.succeed(parentProjection());
            if (threadId === foreignThreadId) return Effect.succeed(foreignProjection(threadId));
            return Effect.die(`unexpected thread ${threadId}`);
          },
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === foreignThreadId
                ? makeThreadShell(foreignProjection(threadId).thread)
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
              dispatch: { sequence: 1, storedEvents: [] },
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

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const foreign = yield* service.readThread(scope, { threadId: foreignThreadId });
    expect(foreign.thread?.threadId).toBe(foreignThreadId);
    expect(foreign.thread?.projectId).toBe(foreignProjectId);
    expect(foreign.items.map((item) => item.text)).toEqual(["Foreign thread said hello"]);

    const sent = yield* service.sendToThread(scope, {
      threadId: foreignThreadId,
      message: "hi",
    });
    expect(sent.threadId).toBe(foreignThreadId);

    parentRuns = [];
    yield* service.readThread(scope, { threadId: foreignThreadId });
    const stale = yield* service
      .sendToThread(scope, { threadId: foreignThreadId, message: "hi again" })
      .pipe(Effect.flip);
    expect(stale.code).toBe("parent_not_active");
    const staleInterrupt = yield* service
      .interruptThread(scope, { threadId: foreignThreadId })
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
    const backgroundSent = yield* service.sendToThread(scope, {
      threadId: foreignThreadId,
      message: "background",
    });
    expect(backgroundSent.threadId).toBe(foreignThreadId);
    const delegate = yield* service
      .delegateTask(scope, { task: "requires a run" })
      .pipe(Effect.flip);
    expect(delegate.code).toBe("parent_not_active");
    const secret = yield* service
      .requestSecret(scope, { label: "Secret", reason: "requires a run" })
      .pipe(Effect.flip);
    expect(secret.code).toBe("parent_not_active");

    parentShell = { ...parentShell, providerInstanceId: customCodexInstanceId };
    const switchedScope = {
      ...scope,
      thread: { ...scope.thread!, providerInstanceId: customCodexInstanceId },
    };
    const switched = yield* service
      .sendToThread(switchedScope, { threadId: foreignThreadId, message: "wrong owner" })
      .pipe(Effect.flip);
    expect(switched.code).toBe("parent_not_active");
    const mismatched = yield* service
      .sendToThread(scope, { threadId: foreignThreadId, message: "stale provider" })
      .pipe(Effect.flip);
    expect(mismatched.code).toBe("parent_not_active");

    parentShell = liveThreadShell(parentThreadId);
    const restarted = yield* service.sendToThread(scope, {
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
      .sendToThread(scope, { threadId: foreignThreadId, message: "archived" })
      .pipe(Effect.flip);
    expect(archived.code).toBe("parent_not_active");

    parentShell = { ...parentShell, archivedAt: null, pendingBackgroundTasks: [] };
    const stopped = yield* service
      .sendToThread(scope, { threadId: foreignThreadId, message: "after stop" })
      .pipe(Effect.flip);
    expect(stopped.code).toBe("parent_not_active");
  }).pipe(Effect.provide(layer));
});

it.effect("requestSecret saves a pasted value to a file without opening a card", () => {
  const projection = makeThreadProjection({
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [{ ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId }],
    updatedAt: now,
  });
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
            Effect.succeed(threadId === parentThreadId ? makeThreadShell(projection.thread) : null),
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

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const before = yield* counted;
    const result = yield* service.requestSecret(scope, {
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
      .requestSecret(scope, {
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
  }).pipe(Effect.provide(layer));
});

const makeSecretRequestItem = (
  id: TurnItemId,
  secretStatus: Extract<OrchestrationV2TurnItem, { type: "secret_request" }>["secretStatus"],
  overrides: Pick<
    Partial<Extract<OrchestrationV2TurnItem, { type: "secret_request" }>>,
    "delivery" | "referenceDelivery" | "nodeId"
  > = {},
) =>
  turnItemFixture({
    type: "secret_request",
    id,
    secretStatus,
    threadId: parentThreadId,
    runId: activeRunId,
    nodeId: null,
    ordinal: 1,
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    label: "Credentials",
    reason: "Test credential request",
    ...overrides,
  });

it.effect(
  "requestSecret returns unsaved notes and replays a legacy saved card as a secretRef",
  () =>
    Effect.gen(function* () {
      const outcomes = ["declined", "cancelled", "pending", "saved"] as const;
      const results = yield* Effect.forEach(outcomes, (outcome) => {
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const projection = () => {
          const card = dispatched.find((command) => command.type === "secret_request.record");
          return makeThreadProjection({
            thread: baseThread({
              threadId: parentThreadId,
              title: "Parent",
              instanceId: parentInstanceId,
              model: "gpt-5.4",
            }),
            runs: [
              {
                ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
                rootNodeId: taskId,
              },
            ],
            turnItems:
              card === undefined
                ? []
                : [
                    makeSecretRequestItem(card.turnItemId, outcome, {
                      nodeId: taskId,
                      ...(outcome === "saved" ? {} : { delivery: "file" }),
                    }),
                  ],
            updatedAt: now,
          });
        };
        const layer = layerOrchestratorService.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () => Effect.sync(projection),
                getThreadEventSequence: () => Effect.succeed(0),
                streamStoredEventsFrom: () => Stream.never,
                getThreadShell: () => Effect.sync(() => makeThreadShell(projection().thread)),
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
            .requestSecret(scope, {
              label: "Staging password",
              reason: "Signs in the QA account.",
              ...(outcome === "saved" ? { clientRequestId: "legacy-card" } : { delivery: "file" }),
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("2 seconds");
          const result = yield* Fiber.join(request);
          return {
            result,
            recorded: dispatched.map((command) =>
              "secretStatus" in command ? command.secretStatus : undefined,
            ),
          };
        }).pipe(Effect.provide(layer));
      });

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
    }),
);

it.effect("requestSecret cancels its card when a steering restart supersedes the request", () => {
  const originalRoot = NodeId.make("node-mcp-secret-root-original");
  const steeredRoot = NodeId.make("node-mcp-secret-root-steered");
  const dispatched: OrchestrationV2ServerCommand[] = [];
  let steered = false;
  const projection = () => {
    const card = dispatched.find(
      (
        command,
      ): command is Extract<OrchestrationV2ServerCommand, { type: "secret_request.record" }> =>
        command.type === "secret_request.record" && command.secretStatus === "pending",
    );
    return makeThreadProjection({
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
      turnItems: card === undefined ? [] : [makeSecretRequestItem(card.turnItemId, "pending")],
      updatedAt: now,
    });
  };
  return Effect.gen(function* () {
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
                        event: events.runUpdated({
                          id: "secret-request-steer",
                          threadId: parentThreadId,
                          occurredAt: now,
                          payload: projection().runs[0]!,
                        }),
                      }) as const,
                  ),
                ),
              ),
            getThreadShell: () => Effect.sync(() => makeThreadShell(projection().thread)),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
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
        .requestSecret(scope, {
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
    }).pipe(Effect.provide(layer));
  });
});

it.effect(
  "requestSecret closes its card when the call is aborted while the card is being recorded",
  () => {
    const statuses: Array<string> = [];
    const projection = () =>
      makeThreadProjection({
        thread: baseThread({
          threadId: parentThreadId,
          title: "Parent",
          instanceId: parentInstanceId,
          model: "gpt-5.4",
        }),
        runs: [
          { ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId },
        ],
        updatedAt: now,
      });

    return Effect.gen(function* () {
      const recorded = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const layer = layerOrchestratorService.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.sync(projection),
              getThreadEventSequence: () => Effect.succeed(0),
              streamStoredEventsFrom: () => Stream.never,
              getThreadShell: () => Effect.sync(() => makeThreadShell(projection().thread)),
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
          .requestSecret(scope, {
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
      }).pipe(Effect.provide(layer));
      expect(statuses).toEqual(["pending", "cancelled"]);
    });
  },
);

it.effect("requestSecret delivers a fields card as one file per field", () => {
  const dispatched: OrchestrationV2ServerCommand[] = [];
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
    return makeThreadProjection({
      thread: baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      }),
      runs: [
        { ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId },
      ],
      turnItems:
        card === undefined
          ? []
          : [makeSecretRequestItem(card.turnItemId, "saved", { delivery: card.delivery })],
      updatedAt: now,
    });
  };
  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.sync(projection),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.never,
          getThreadShell: () => Effect.sync(() => makeThreadShell(projection().thread)),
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

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const refused = yield* service
      .requestSecret(scope, {
        label: "Staging login",
        reason: "Signs in the QA account.",
        fields,
        value: "pw",
      })
      .pipe(Effect.flip);
    expect(refused.code).toBe("invalid_request");
    expect(dispatched).toEqual([]);

    const result = yield* service.requestSecret(scope, {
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
      yield* service.requestSecret(scope, {
        label: "Staging login",
        reason: "Signs in the QA account.",
        fields,
        delivery: "secretRef",
      }),
    ).toEqual({ status: "saved", secretRefs });
  }).pipe(Effect.provide(layer));
});

it.effect.each([false, true])(
  "recovers a wrapped overflow on the original deadline and honors a save racing the timeout (%s)",
  (saveOnClose) =>
    Effect.gen(function* () {
      const firstListen = yield* Deferred.make<void>();
      const overflow = yield* Deferred.make<void>();
      const secondListen = yield* Deferred.make<void>();
      const cardWrites: string[] = [];
      const order: string[] = [];
      const cursors: number[] = [];
      const cardReads: unknown[] = [];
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
              getThreadShell: () => Effect.succeed(makeThreadShell(thread)),
              getThreadEventSequence: () =>
                Effect.sync(() => {
                  order.push(`cursor:${sequence}`);
                  return sequence;
                }),
              getThreadRecords: (_id, fields, filter) =>
                Effect.sync(() => {
                  if (fields.some((field) => field === "turnItems")) {
                    order.push("projection");
                    cardReads.push(filter);
                  }
                  return makeThreadProjection({
                    thread,
                    runs: [run],
                    turnItems:
                      card === undefined
                        ? []
                        : [
                            makeSecretRequestItem(card.id, card.status, {
                              nodeId: taskId,
                              referenceDelivery: true,
                            }),
                          ],
                  });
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
                        new OrchestratorDomainEventStreamError({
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
        const first = yield* service.requestSecret(scope, input).pipe(Effect.forkChild);
        yield* Deferred.await(firstListen);
        expect(order).toEqual(["cursor:10", "projection", "projection"]);
        const joined = yield* service
          .requestSecret(scope, { ...input, timeoutMs: 60_000 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        for (const change of [
          { delivery: "file" as const },
          { fields: [{ name: "token", label: "Token" }] },
        ]) {
          const mismatch = yield* service
            .requestSecret(scope, { ...input, ...change })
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
        for (const filter of cardReads) {
          expect(filter).toMatchObject({ runIds: [run.id], turnItemRunIds: [run.id] });
        }
      }).pipe(Effect.provide(layer));
    }),
);
