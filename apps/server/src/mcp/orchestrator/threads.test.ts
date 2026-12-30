import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpFailure,
  type OrchestratorMcpThreadListResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqliteTestkit from "../../persistence/Sqlite.testkit.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { turnItemFixture } from "../../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { idleThreadProjection } from "../McpToolAccess.testkit.ts";
import { OrchestratorMcpService } from "../OrchestratorMcpService.ts";
import {
  layerOrchestratorWithDefaultMocks,
  makeContextTransfer,
  makeScope,
  makeThreadProjection,
  makeThreadShell,
} from "../OrchestratorMcpService.testkit.ts";

const parentId = ThreadId.make("parent");
const scope = makeScope({
  environmentId: EnvironmentId.make("env"),
  requestNamespace: "provider-session:test",
  thread: {
    threadId: parentId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
});

it.effect("rejects self-waits unless waiting for delegated work to settle", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const refused = yield* service.waitForThread(scope, { threadId: parentId }).pipe(Effect.flip);
    assert.equal(refused.code, "invalid_request");
    assert.include(refused.message, "untilDelegatedWorkSettled: true");
    const allowed = yield* service.waitForThread(scope, {
      threadId: parentId,
      untilDelegatedWorkSettled: true,
    });
    assert.isFalse(allowed.timedOut);
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadRecords: () => Effect.succeed(makeThreadProjection({ thread: { id: parentId } })),
        waitForThread: (input) => {
          assert.isTrue(input.untilDelegatedWorkSettled);
          return Effect.succeed({ threadId: parentId, run: null, timedOut: false });
        },
      }),
    ),
  ),
);

it.effect("refuses a running caller's wait on its own thread before it can time out", () => {
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    for (const input of [{}, { untilDelegatedWorkSettled: true }, { untilOutput: true }]) {
      const refused = yield* service
        .waitForThread(scope, { threadId: parentId, ...input })
        .pipe(Effect.flip);
      assert.equal(refused.code, "invalid_request");
      assert.include(refused.message, "still active");
    }
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadRecords: () =>
          Effect.succeed(
            makeThreadProjection({
              thread: { id: parentId },
              runs: [{ id: RunId.make("run:own"), status: "running" }],
            }),
          ),
        waitForThread: () => Effect.die("A self-wait must not start."),
      }),
    ),
  );
});

it.effect("hydrates only the selected historical matches", () => {
  const rows = Array.from({ length: 50 }, (_, i) =>
    makeThreadShell({
      id: ThreadId.make(`thread:${i}`),
      status: i % 2 ? "completed" : "failed",
    }),
  );
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const page = yield* service.listThreads(scope, {
      allProjects: true,
      statuses: ["completed"],
      limit: 1,
      cursor: 2,
    });
    assert.equal(page.total, 25);
    assert.equal(page.nextCursor, 3);
    assert.equal(page.threads[0]?.threadId, rows[5]?.id);
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadRecords: () => Effect.succeed(makeThreadProjection({ thread: { id: parentId } })),
        listProjectThreads: () => Effect.succeed(rows),
        listActiveShellIndex: () =>
          Effect.succeed(rows.map((row) => ({ ...row, mayBeLive: false, hasRemoteTasks: false }))),
        getInactiveThreadStatuses: () =>
          Effect.succeed(new Map(rows.map((row) => [row.id, row.status]))),
        getShellSnapshot: (input) => {
          assert.deepEqual(input?.threadIds, [rows[5]!.id]);
          return Effect.succeed({ threads: [rows[5]!] } as never);
        },
      }),
    ),
  );
});

const client = makeScope({
  environmentId: EnvironmentId.make("env"),
  requestNamespace: "client:test",
  thread: undefined,
  client: { sessionId: "client", label: "Claude Code", access: "full-access" },
});

it.effect.each([
  { caller: "agent", scope },
  { caller: "client", scope: client },
])("fits a $caller's list pages to the result budget and resumes at the row left out", (row) => {
  // One page by `limit`, so only the size can split it.
  const threads = Array.from({ length: 100 }, (_, index) =>
    makeThreadShell({
      id: ThreadId.make(`thread:${index}`),
      title: "t".repeat(400),
      ...(index === 1
        ? {
            pendingBackgroundTasks: [
              { taskId: "shell", kind: "command" as const, description: "x".repeat(40_000) },
            ],
          }
        : {}),
    }),
  );
  // The first thread has no shell, so the cursor runs one ahead of the rows listed.
  const withShells = threads.slice(1);
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const listed: Array<ThreadId> = [];
    let pages = 0;
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: OrchestratorMcpThreadListResult = yield* service.listThreads(row.scope, {
        allProjects: true,
        limit: 100,
        cursor,
      });
      assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
      listed.push(...page.threads.map((thread) => thread.threadId));
      pages += 1;
      cursor = page.nextCursor;
    }
    assert.isAbove(pages, 1);
    assert.deepEqual(
      listed,
      withShells.map(({ id }) => id),
    );
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadRecords: () => Effect.succeed(makeThreadProjection({ thread: { id: parentId } })),
        listProjectThreads: () => Effect.succeed(threads),
        getShellSnapshot: (input) =>
          Effect.succeed({
            threads: withShells.filter(({ id }) => input?.threadIds?.includes(id)),
          } as never),
      }),
    ),
  );
});

it.effect("shows an agent the newest run and the thread's details only on the newest page", () => {
  const id = ThreadId.make("long");
  const at = DateTime.makeUnsafe(0);
  const runs = Array.from({ length: 12 }, (_, index) => ({
    id: RunId.make(`run:${index + 1}`),
    ordinal: index + 1,
    status: "completed" as const,
    startedAt: at,
    completedAt: at,
  }));
  const loaded: Array<number | undefined> = [];
  let hasMore = true;
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const newest = yield* service.readThread(scope, { threadId: id });
    assert.deepEqual(
      newest.recentRuns?.map((run) => run.ordinal),
      [12],
    );
    assert.equal(newest.thread?.status, "completed");
    assert.equal(newest.thread?.runCount, 12);
    for (const absent of ["branch", "settled", "archived", "pullRequests", "interactionMode"]) {
      assert.notProperty(newest.thread, absent);
    }

    const identity = { threadId: id, title: newest.thread!.title, link: newest.thread?.link };
    for (const later of [
      { beforePosition: 4 },
      { afterPosition: 2 },
      { itemId: TurnItemId.make("item") },
    ]) {
      const page = yield* service.readThread(scope, { threadId: id, ...later });
      assert.deepEqual(page.thread, identity);
      assert.isUndefined(page.recentRuns);
      const requested = yield* service.readThread(scope, { threadId: id, ...later, runLimit: 2 });
      assert.deepEqual(
        requested.recentRuns?.map((run) => run.ordinal),
        [12, 11],
      );
    }
    // Agents catch up on a running thread by reading forward to its end.
    hasMore = false;
    const caughtUp = yield* service.readThread(scope, { threadId: id, afterPosition: 2 });
    assert.equal(caughtUp.thread?.status, "completed");
    assert.isUndefined(caughtUp.recentRuns);
    // The newest run still decides the status on pages that list none.
    assert.deepEqual([...new Set(loaded)], [1, 2]);

    loaded.length = 0;
    const outside = yield* service.readThread(client, { threadId: id, afterPosition: 2 });
    assert.lengthOf(outside.recentRuns ?? [], 10);
    assert.isNull(outside.thread?.branch);
    assert.deepEqual(loaded, [10]);
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadShell: () => Effect.succeed(makeThreadShell({ id })),
        getThreadRecords: (threadId) =>
          Effect.succeed(makeThreadProjection({ thread: { id: threadId } })),
        getProjectThreadRecords: (_input, fields, filter) => {
          if (fields.some((field) => field === "runs")) loaded.push(filter?.latestRunLimit);
          return Effect.succeed(
            makeThreadProjection({
              thread: { id },
              runs: runs.slice(-(filter?.latestRunLimit ?? runs.length)),
            }),
          );
        },
        getRunCount: () => Effect.succeed(runs.length),
        getTimelinePage: () =>
          Effect.succeed({ items: [], totalItems: 9, hasMore, hasEarlier: true }),
      }),
    ),
  );
});

it.effect("acknowledges the returned report when a later queued turn finished silently", () => {
  const id = ThreadId.make("child");
  const taskId = NodeId.make("task");
  const report = RunId.make("run:report");
  const silent = RunId.make("run:silent");
  const at = DateTime.makeUnsafe(0);
  const item = turnItemFixture({
    type: "assistant_message",
    id: TurnItemId.make("item"),
    threadId: id,
    runId: report,
    messageId: MessageId.make("message"),
    nodeId: null,
    ordinal: 1,
    status: "completed",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    text: "Report",
    streaming: false,
  });
  const parent = makeThreadProjection({
    thread: { id: parentId },
    subagents: [
      {
        id: taskId,
        status: "completed",
        result: item.text,
        childThreadId: id,
        completionDelivery: { state: "pending" },
      },
    ],
  });
  const shell = makeThreadShell({
    id,
    lineage: { rootThreadId: parentId, parentThreadId: parentId, relationshipToParent: "subagent" },
  });
  const child = makeThreadProjection({
    thread: { id, lineage: shell.lineage, forkedFrom: { type: "node", nodeId: taskId } },
    runs: [report, silent].map((id, i) => ({
      id,
      ordinal: i + 1,
      status: "completed" as const,
      startedAt: at,
      completedAt: at,
    })),
    turnItems: [item],
    contextTransfers: [
      makeContextTransfer({
        type: "subagent_result",
        sourceThreadId: id,
        targetThreadId: parentId,
        sourcePoint: { runId: silent },
      }),
    ],
  });
  const acknowledged: Array<NodeId> = [];
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const page = yield* service.readThread(scope, { threadId: id, omitHeader: true });
    assert.equal(page.items[0]?.text, item.text);
    assert.deepEqual(acknowledged, [taskId]);
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadShell: () => Effect.succeed(shell),
        getProjectThreadRecords: () => Effect.succeed(child),
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.succeed(
            threadId === parentId
              ? parent
              : {
                  ...child,
                  turnItems: filter?.turnItemRunIds?.includes(report) ? [item] : [],
                },
          ),
        getTimelinePage: () =>
          Effect.succeed({
            items: [
              { item, position: 0, visibility: "local", sourceThreadId: id, sourceItemId: item.id },
            ],
            totalItems: 1,
            hasMore: false,
            hasEarlier: false,
          }),
        dispatch: (command) => {
          if (command.type === "delegated_task.completion-delivery.acknowledge")
            acknowledged.push(command.taskId);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      }),
    ),
  );
});

const waveId = "wave:one";
const seat = (id: string, wave: string | undefined, parent: ThreadId = parentId) => ({
  wave,
  taskId: NodeId.make(`task:${id}`),
  shell: makeThreadShell({
    id: ThreadId.make(id),
    lineage: { rootThreadId: parentId, parentThreadId: parent, relationshipToParent: "subagent" },
    forkedFrom: { type: "node", nodeId: NodeId.make(`task:${id}`) },
  }),
});
const seatA = seat("seat-a", waveId);
const seatB = seat("seat-b", waveId);
const seatC = seat("seat-c", waveId);
const otherWaveSeat = seat("seat-other-wave", "wave:two");
const plainChild = seat("plain-child", undefined);
const helperOfA = seat("helper-of-a", undefined, seatA.shell.id);
const helperOfB = seat("helper-of-b", undefined, seatB.shell.id);
const forkOfB = makeThreadShell({
  id: ThreadId.make("fork-of-b"),
  lineage: { rootThreadId: parentId, parentThreadId: seatB.shell.id, relationshipToParent: "fork" },
});
const delegated = [seatA, seatB, seatC, otherWaveSeat, plainChild, helperOfA, helperOfB];
const waveShells = [
  makeThreadShell({ id: parentId }),
  ...delegated.map(({ shell }) => shell),
  forkOfB,
];
const siblingSide = [seatB.shell.id, seatC.shell.id, helperOfB.shell.id, forkOfB.id];
const scopeOf = (threadId: ThreadId) =>
  makeScope({ ...scope, thread: { ...scope.thread!, threadId } });

const waveReads: Parameters<typeof layerOrchestratorWithDefaultMocks>[0] = {
  getThreadShell: (id) => Effect.succeed(waveShells.find((shell) => shell.id === id) ?? null),
  getThreadRecords: (id) =>
    Effect.succeed({
      ...makeThreadProjection({
        thread: { id },
        subagents: delegated
          .filter(({ shell }) => shell.lineage.parentThreadId === id)
          .map(({ taskId, wave, shell }) => ({
            id: taskId,
            status: "running" as const,
            childThreadId: shell.id,
            ...(wave === undefined ? {} : { waveId: wave }),
          })),
      }),
      thread: idleThreadProjection(waveShells.find((shell) => shell.id === id)!).thread,
    }),
  getProjectThreadRecords: ({ threadId }) =>
    Effect.succeed(idleThreadProjection(waveShells.find((shell) => shell.id === threadId)!)),
  getWave: (_threadId, key) =>
    Effect.succeed({
      members: delegated
        .filter(({ wave }) => wave === key)
        .map(({ shell, taskId }) => ({ thread_id: shell.id, task_id: taskId })),
    } as never),
  waitForThread: ({ threadId }) => Effect.succeed({ threadId, run: null, timedOut: false }),
  listProjectThreads: () => Effect.succeed(waveShells),
  getShellSnapshot: (input) =>
    Effect.succeed({
      threads: waveShells.filter(({ id }) => input?.threadIds?.includes(id)),
    } as never),
};
const layerWave = layerOrchestratorWithDefaultMocks(waveReads);

it.effect("a wave seat cannot tell its sibling seats from threads that do not exist", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const attempts = Effect.fnUntraced(function* (caller: ThreadId, threadId: ThreadId) {
      const refusal = <A>(call: Effect.Effect<A, OrchestratorMcpFailure>) =>
        call.pipe(
          Effect.flip,
          Effect.map(({ code, message }) => ({
            code,
            message: message.replaceAll(threadId, "<id>"),
          })),
        );
      const from = scopeOf(caller);
      return [
        yield* refusal(service.readThread(from, { threadId })),
        yield* refusal(service.readThread(from, { threadId, query: "secret" })),
        yield* refusal(service.waitForThread(from, { threadId })),
        yield* refusal(service.sendToThread(from, { threadId, message: "hello" })),
        yield* refusal(service.interruptThread(from, { threadId })),
        yield* refusal(service.updateThread(from, { threadId, action: "rename", title: "Mine" })),
      ];
    });
    // A helper the seat starts is bound by the same rule.
    for (const caller of [seatA.shell.id, helperOfA.shell.id]) {
      const missing = yield* attempts(caller, ThreadId.make("missing"));
      assert.isTrue(missing.every(({ code }) => code === "thread_not_found"));
      for (const threadId of siblingSide) {
        assert.deepEqual(yield* attempts(caller, threadId), missing, `${caller} -> ${threadId}`);
      }
    }
  }).pipe(Effect.provide(layerWave)),
);

it.effect("wave isolation leaves the dispatcher and unrelated threads reachable", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const reach = (caller: ThreadId, threadId: ThreadId) =>
      service.waitForThread(scopeOf(caller), { threadId });
    for (const threadId of [parentId, plainChild.shell.id, otherWaveSeat.shell.id]) {
      yield* reach(seatA.shell.id, threadId);
    }
    yield* reach(seatA.shell.id, helperOfA.shell.id);
    yield* reach(helperOfA.shell.id, seatA.shell.id);
    for (const caller of [parentId, plainChild.shell.id, otherWaveSeat.shell.id]) {
      for (const threadId of siblingSide) yield* reach(caller, threadId);
    }
  }).pipe(Effect.provide(layerWave)),
);

it.effect("a wave seat's thread list and total leave out its sibling seats", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const list = (caller: ThreadId) =>
      service.listThreads(scopeOf(caller), { allProjects: true, includeSubagents: true });
    const seen = yield* list(seatA.shell.id);
    const visible = waveShells.map(({ id }) => id).filter((id) => !siblingSide.includes(id));
    assert.deepEqual(
      seen.threads.map(({ threadId }) => threadId),
      visible,
    );
    assert.equal(seen.total, visible.length);
    assert.equal((yield* list(parentId)).total, waveShells.length);
  }).pipe(Effect.provide(layerWave)),
);

const itemAt = DateTime.makeUnsafe(0);
const itemBase = (id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId: parentId,
  runId: null,
  nodeId: null,
  ordinal,
  status: "completed" as const,
  startedAt: itemAt,
  completedAt: itemAt,
  updatedAt: itemAt,
});
const chat = (id: string, ordinal: number, messageId = `message:${id}`) =>
  turnItemFixture({
    ...itemBase(id, ordinal),
    type: "user_message",
    messageId: MessageId.make(messageId),
    createdBy: "agent",
    creationSource: "server",
    inputIntent: "turn_start",
    text: `needle ${id}`,
    attachments: [],
  });
const taskRow = (id: string, ordinal: number, task: string, childThreadId: ThreadId | null) =>
  turnItemFixture({
    ...itemBase(id, ordinal),
    type: "subagent",
    subagentId: NodeId.make(task),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId,
    prompt: "",
    result: `needle ${id}`,
  });
const toolRow = (id: string, ordinal: number, input: unknown) =>
  turnItemFixture({
    ...itemBase(id, ordinal),
    type: "dynamic_tool",
    toolName: "task_status",
    input,
    output: `needle ${id}`,
  });
const dispatcherItems: ReadonlyArray<OrchestrationV2TurnItem> = [
  chat("chat-1", 1),
  taskRow("row-a", 2, seatA.taskId, seatA.shell.id),
  taskRow("hidden-row-b", 3, seatB.taskId, seatB.shell.id),
  // Known by its thread alone, and by its task alone.
  taskRow("hidden-row-c", 4, "task:renamed", seatC.shell.id),
  taskRow("hidden-row-c2", 5, seatC.taskId, null),
  chat("hidden-notice", 6, `message:${waveId}:final`),
  toolRow("hidden-tool", 7, { waveId }),
  taskRow("row-other-wave", 8, otherWaveSeat.taskId, otherWaveSeat.shell.id),
  chat("chat-2", 9),
  toolRow("tool", 10, { waveId: "wave:two" }),
  chat("hidden-notice-2", 11, `message:${waveId}:1`),
];
const visibleTo = (types?: ReadonlyArray<string>) =>
  dispatcherItems
    .filter(({ id, type }) => !id.startsWith("hidden") && (types?.includes(type) ?? true))
    .map(({ id }) => id);

const layerDispatcherTimeline = Layer.unwrap(
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { thread } = idleThreadProjection(waveShells[0]!);
    yield* (yield* ProjectStore.ProjectStoreV2).apply({
      sequence: 0,
      eventId: EventId.make("project"),
      aggregateKind: "project",
      aggregateId: ProjectId.make(thread.projectId),
      occurredAt: DateTime.formatIso(itemAt),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: thread.projectId,
        title: "Project",
        workspaceRoot: "/work",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(itemAt),
        updatedAt: DateTime.formatIso(itemAt),
      },
    });
    yield* store.apply({
      id: EventId.make("dispatcher"),
      threadId: parentId,
      type: "thread.created",
      occurredAt: itemAt,
      payload: thread,
    });
    for (const item of dispatcherItems) {
      yield* store.apply({
        id: EventId.make(`event:${item.id}`),
        threadId: parentId,
        type: "turn-item.updated",
        occurredAt: itemAt,
        payload: item,
      });
    }
    return layerOrchestratorWithDefaultMocks({
      ...waveReads,
      getThreadShell: (id) =>
        Effect.succeed(
          id === parentId
            ? {
                ...waveShells[0]!,
                pendingBackgroundTasks: [seatA, seatB].map(({ taskId, shell }) => ({
                  taskId,
                  kind: "subagent" as const,
                  description: shell.id,
                  childThreadId: shell.id,
                })),
              }
            : (waveShells.find((shell) => shell.id === id) ?? null),
        ),
      getRunCount: () => Effect.succeed(0),
      getTimelinePage: (id, options) => store.getTimelinePage(id, options).pipe(Effect.orDie),
      searchThread: (input) => store.searchThread(input).pipe(Effect.orDie),
    });
  }),
).pipe(
  Layer.provide(
    Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
      Layer.provide(SqliteTestkit.layerMemory),
    ),
  ),
);

it.effect("a wave seat reads its dispatcher without its siblings' work", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    type Input = Omit<Parameters<typeof service.readThread>[1], "threadId">;
    const read = (input: Input, caller = seatA.shell.id) =>
      service.readThread(scopeOf(caller), { threadId: parentId, ...input });
    const ids = (page: { readonly items: ReadonlyArray<{ readonly itemId: string }> }) =>
      page.items.map(({ itemId }) => itemId);

    for (const caller of [seatA.shell.id, helperOfA.shell.id]) {
      const whole = yield* read({ view: "activity" }, caller);
      assert.deepEqual(ids(whole), visibleTo());
      assert.isFalse(whole.hasMore);
      assert.isNull(whole.earlierPosition);
      assert.deepEqual(
        whole.thread?.pendingBackgroundTasks?.map(({ childThreadId }) => childThreadId),
        [seatA.shell.id],
      );
      const rows = yield* read({ view: "activity", itemTypes: ["subagent"] }, caller);
      assert.deepEqual(ids(rows), visibleTo(["subagent"]));
      assert.deepEqual(ids(yield* read({}, caller)), visibleTo(["user_message"]));
    }
    // Everyone else still sees it all.
    for (const caller of [parentId, plainChild.shell.id, otherWaveSeat.shell.id]) {
      assert.include(ids(yield* read({ view: "activity" }, caller)), "hidden-row-b");
    }
    for (const { id } of dispatcherItems) {
      const found = yield* read({ view: "activity", itemId: id });
      assert.deepEqual(ids(found), id.startsWith("hidden") ? [] : [id], id);
      assert.isFalse(found.hasMore);
    }

    // Pages stay full across hidden rows, and the last one says nothing follows.
    const forward: string[] = [];
    let after = -1;
    for (let more = true; more;) {
      const page = yield* read({ view: "activity", limit: 2, afterPosition: after });
      assert.isAtLeast(page.items.length, 1);
      forward.push(...ids(page));
      after = page.nextPosition ?? after;
      more = page.hasMore;
    }
    assert.deepEqual(forward, visibleTo());
    const backward: string[] = [];
    let before: number | null = Number.MAX_SAFE_INTEGER;
    while (before !== null) {
      const page: Effect.Success<ReturnType<typeof read>> = yield* read({
        view: "activity",
        limit: 2,
        beforePosition: before,
      });
      assert.isAtLeast(page.items.length, 1);
      backward.unshift(...ids(page));
      before = page.earlierPosition ?? null;
    }
    assert.deepEqual(backward, visibleTo());
  }).pipe(Effect.provide(layerDispatcherTimeline)),
);

it.effect("a wave seat's search of its dispatcher neither shows nor counts sibling results", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const find = (
      input: Omit<Parameters<typeof service.readThread>[1], "threadId">,
      caller = seatA.shell.id,
    ) => service.readThread(scopeOf(caller), { threadId: parentId, query: "needle", ...input });
    const all = yield* find({});
    assert.deepEqual(
      all.items.map(({ itemId }) => String(itemId)),
      ["chat-1", "chat-2"],
    );
    assert.equal(all.find?.totalMatches, 2);
    assert.equal((yield* find({}, parentId)).find?.totalMatches, 4);
    const probe = yield* find({ query: "needle hidden-notice" });
    assert.equal(probe.find?.totalMatches, 0);
    assert.deepEqual(probe.items, []);
    assert.equal((yield* find({ itemId: TurnItemId.make("hidden-notice") })).find?.totalMatches, 0);

    const last = yield* find({ limit: 1, beforePosition: 100 });
    assert.deepEqual(
      last.items.map(({ itemId }) => String(itemId)),
      ["chat-2"],
    );
    assert.equal(last.find?.activeIndex, 1);
    assert.isFalse(last.hasMore);
    const earlier = yield* find({ limit: 1, beforePosition: last.earlierPosition! });
    assert.equal(earlier.items[0]?.itemId, "chat-1");
    assert.isNull(earlier.earlierPosition);
  }).pipe(Effect.provide(layerDispatcherTimeline)),
);

it.effect("hides sibling waveRunLedgers and in-flight delegate_wave briefs from a wave seat", () =>
  Effect.gen(function* () {
    const inFlightWave = turnItemFixture({
      ...itemBase("hidden-inflight-wave", 12),
      type: "dynamic_tool",
      toolName: "mcp__hobotnica__delegate_wave",
      input: { tasks: [{ task: "Seat A brief" }, { task: "SECRET SEAT B BRIEF" }] },
      output: null,
    });
    const proxiedInFlightWave = turnItemFixture({
      ...itemBase("hidden-proxied-wave", 13),
      type: "dynamic_tool",
      toolName: "tool_call",
      input: {
        name: "delegate_wave",
        arguments: { tasks: [{ task: "SECRET PROXIED BRIEF" }] },
      },
      output: null,
    });
    const inFlightStatus = turnItemFixture({
      ...itemBase("hidden-inflight-status", 14),
      type: "dynamic_tool",
      toolName: "task_status",
      input: { waveId: "client-req-alias" },
      output: null,
    });
    const completedOtherWave = turnItemFixture({
      ...itemBase("visible-other-wave", 15),
      type: "dynamic_tool",
      toolName: "delegate_wave",
      input: { tasks: [{ task: "Other wave brief" }] },
      output: { waveId: "wave:other" },
    });
    const ledgerRollup = {
      runs: 2,
      wallMs: 1000,
      turnCount: 2,
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
      usageStatus: "complete" as const,
      pausedCount: 0,
      ackRuns: 0,
    };
    const allItems = [inFlightWave, proxiedInFlightWave, inFlightStatus, completedOtherWave].map(
      (item, idx) => ({
        position: idx,
        visibility: "local" as const,
        sourceThreadId: parentId,
        sourceItemId: item.id,
        item,
      }),
    );
    const parentProjection = makeThreadProjection({
      thread: { id: parentId },
      waveRunLedgers: {
        [waveId]: ledgerRollup,
        "wave:other": ledgerRollup,
      },
    });
    const layer = layerOrchestratorWithDefaultMocks({
      ...waveReads,
      getProjectThreadRecords: ({ threadId: id }) =>
        Effect.succeed(
          id === parentId ? parentProjection : makeThreadProjection({ thread: { id } }),
        ),
      getRunCount: () => Effect.succeed(0),
      getTimelinePage: () =>
        Effect.succeed({
          items: allItems,
          totalItems: allItems.length,
          hasMore: false,
          hasEarlier: false,
        }),
    });
    const service = yield* OrchestratorMcpService.pipe(Effect.provide(layer));
    const seatRead = yield* service.readThread(scopeOf(seatA.shell.id), {
      threadId: parentId,
      view: "activity",
    });
    assert.deepEqual(Object.keys(seatRead.waveRunLedgers ?? {}), ["wave:other"]);
    assert.deepEqual(
      seatRead.items.map(({ itemId }) => String(itemId)),
      ["visible-other-wave"],
    );
    assert.notInclude(JSON.stringify(seatRead), "SECRET SEAT B BRIEF");
    assert.notInclude(JSON.stringify(seatRead), "SECRET PROXIED BRIEF");
    assert.notInclude(JSON.stringify(seatRead), waveId);

    const parentRead = yield* service.readThread(scopeOf(parentId), {
      threadId: parentId,
      view: "activity",
    });
    assert.deepEqual(Object.keys(parentRead.waveRunLedgers ?? {}).sort(), [waveId, "wave:other"]);
    assert.lengthOf(parentRead.items, 4);
  }),
);

it.effect("keeps readThread within the 30,000-byte ceiling even with 5-digit positions", () =>
  Effect.gen(function* () {
    const bigText = "x".repeat(4_000);
    const rows = Array.from({ length: 12 }, (_, index) => {
      const position = 10_000 + index;
      const messageId = MessageId.make(`message:pos-${position}`);
      return {
        position,
        visibility: "local" as const,
        sourceThreadId: parentId,
        sourceItemId: TurnItemId.make(`item-${position}`),
        item: turnItemFixture({
          ...itemBase(`item-${position}`, index),
          type: "user_message",
          messageId,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text: bigText,
          attachments: [],
        }),
      };
    });
    const messages = rows.map((row) => ({
      id: (row.item as { readonly messageId: MessageId }).messageId,
      text: bigText,
      attachments: [],
    }));
    const layer = layerOrchestratorWithDefaultMocks({
      getThreadShell: () => Effect.succeed(makeThreadShell({ id: parentId })),
      getThreadRecords: () =>
        Effect.succeed(makeThreadProjection({ thread: { id: parentId }, messages })),
      getProjectThreadRecords: () =>
        Effect.succeed(makeThreadProjection({ thread: { id: parentId }, messages })),
      getRunCount: () => Effect.succeed(0),
      getTimelinePage: () =>
        Effect.succeed({
          items: rows,
          totalItems: 20_000,
          hasMore: true,
          hasEarlier: true,
        }),
    });
    const service = yield* OrchestratorMcpService.pipe(Effect.provide(layer));
    const page = yield* service.readThread(scope, { threadId: parentId, limit: 12 });
    assert.isAtLeast(page.nextPosition ?? 0, 10_000);
    assert.isAtLeast(page.earlierPosition ?? 0, 10_000);
    assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
  }),
);
